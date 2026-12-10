//! Rule evaluation (SPEC sections 4 and 5): what every rule shares. The subjects, the
//! filters and the exemptions are applied here, and the check of the constraint finds the
//! violations (SPEC 4.15).

use crate::check::{Check, Checker, Scope, Setup};
use crate::checks::{error, unit_list, unknown_values, verified_targets};
use crate::cycles;
use crate::error::{ErrorCode, Role, RuleError};
use crate::filters::Filters;
use crate::index::{Index, Tables};
use crate::items;
use crate::lengths;
use crate::model::{FactSet, KindFilter, RawPattern, What};
use crate::pattern::{join, Path, Pattern};
use crate::reach;
use crate::rule::{Constraint, Exemption, Include, Rule, Subjects};
use crate::uses;
use crate::violation::Violation;

/// Evaluates one rule against one fact set.
///
/// Returns the violations in fact order, or the reasons why the rule cannot be evaluated.
pub fn evaluate(rule: &Rule, facts: &FactSet) -> Result<Vec<Violation>, Vec<RuleError>> {
    evaluate_with(rule, &rule.constraint, facts, &Tables::new(facts))
}

/// A fact set with the lookups that every evaluation over it needs, made once. Evaluate many
/// rules over one fact set with it: each rule then costs only what depends on the rule.
#[derive(Debug, Clone)]
pub struct Prepared {
    facts: FactSet,
    tables: Tables,
}

impl Prepared {
    /// Makes the lookups of a fact set.
    pub fn new(facts: FactSet) -> Prepared {
        let tables = Tables::new(&facts);
        Prepared { facts, tables }
    }

    /// The fact set.
    pub fn facts(&self) -> &FactSet {
        &self.facts
    }

    /// Evaluates one rule, as [`evaluate`] does.
    pub fn evaluate(&self, rule: &Rule) -> Result<Vec<Violation>, Vec<RuleError>> {
        evaluate_with(rule, &rule.constraint, &self.facts, &self.tables)
    }

    /// Evaluates the subjects, the filters and the exemptions of a rule with another check
    /// than its constraint.
    pub(crate) fn evaluate_check(
        &self,
        rule: &Rule,
        check: &dyn Check,
    ) -> Result<Vec<Violation>, Vec<RuleError>> {
        evaluate_with(rule, check, &self.facts, &self.tables)
    }
}

/// The built-in constraints, each a check like a check of the user.
impl Check for Constraint {
    fn prepare<'c>(&'c self, setup: &mut Setup<'_>) -> Box<dyn Checker + 'c> {
        match self {
            Constraint::MustNotUse(targets) => uses::not_use(targets, setup),
            Constraint::MustOnlyUse(targets) => uses::only_use(targets, setup),
            Constraint::MustNotContain(markers) => uses::not_contain(markers, setup),
            Constraint::MustBeAcyclic(slices) => cycles::acyclic(slices.as_deref(), setup),
            Constraint::MustBeIndependent(slices) => uses::independent(slices, setup),
            Constraint::MustOnlyBeEnteredThrough { slices, entries } => {
                uses::only_entered_through(slices, entries, setup)
            }
            Constraint::MustBeUsed => reach::used(setup),
            Constraint::MustNotReach(targets) => reach::not_reach(targets, setup),
            Constraint::MustBeReachableFrom(roots) => reach::reachable_from(roots, setup),
            Constraint::MustBeIn(places) => reach::in_places(places, setup),
            Constraint::MustOnlyBeUsedBy(users) => uses::only_used_by(users, setup),
            Constraint::MustNotExceedLines(limit) => lengths::units(*limit, setup),
            Constraint::Items(rule_items) => items::prepare(rule_items, setup),
            Constraint::Custom(custom) => custom.prepare(setup),
        }
    }
}

fn evaluate_with(
    rule: &Rule,
    check: &dyn Check,
    facts: &FactSet,
    tables: &Tables,
) -> Result<Vec<Violation>, Vec<RuleError>> {
    if !tables.invalid.is_empty() {
        return Err(tables.invalid.clone());
    }
    let mut index = Index::new(facts, tables);

    let mut errors = Vec::new();

    if rule.name.is_empty() {
        errors.push(error(ErrorCode::EmptyName, None, None));
    }

    // Subjects.
    let errors_before_subjects = errors.len();
    let subjects = Selection::new(
        &rule.subjects,
        [Role::Subject, Role::SubjectException],
        facts,
        &mut errors,
    );
    // For each unit, by position: whether the rule selects it.
    let selected: Vec<bool> = facts.units.iter().map(|unit| subjects.has(unit)).collect();
    if errors.len() == errors_before_subjects && !selected.contains(&true) {
        errors.push(error(ErrorCode::NoSubjects, None, None));
    }

    // Constraint.
    let checker = check.prepare(&mut Setup::new(facts, &selected, &mut errors));

    // Filters.
    match &rule.kinds {
        KindFilter::All => {}
        KindFilter::Only(kinds) => {
            if kinds.is_empty() {
                errors.push(error(ErrorCode::EmptyList, Some(Role::Kind), None));
            }
            unknown_values(
                kinds,
                &facts.kinds,
                ErrorCode::UnknownKind,
                Role::Kind,
                &mut errors,
            );
        }
        KindFilter::Except(kinds) => {
            unknown_values(
                kinds,
                &facts.kinds,
                ErrorCode::UnknownKind,
                Role::Kind,
                &mut errors,
            );
        }
    }
    unknown_values(
        &rule.ignore_tags,
        &facts.tags,
        ErrorCode::UnknownTag,
        Role::Tag,
        &mut errors,
    );

    unknown_values(
        &rule.properties,
        &facts.properties,
        ErrorCode::UnknownProperty,
        Role::Property,
        &mut errors,
    );

    let exemptions: Vec<(Selection, Vec<Pattern>)> = rule
        .exemptions
        .iter()
        .map(|exemption| exemption_patterns(exemption, facts, &mut errors))
        .collect();

    if !errors.is_empty() {
        return Err(errors);
    }

    let filters = Filters {
        name: &rule.name,
        ignore_tags: &rule.ignore_tags,
        kinds: &rule.kinds,
        candidates: rule.candidates,
    };
    if !exemptions.is_empty() {
        let unused = exempt_facts(
            &filters,
            &mut index,
            &exemptions,
            checker.reads_references(),
        );
        if !unused.is_empty() {
            let separator = facts.separator.as_str();
            let list = |patterns: &[RawPattern]| {
                let printed: Vec<String> = patterns
                    .iter()
                    .map(|pattern| join(pattern, separator))
                    .collect();
                printed.join(", ")
            };
            return Err(unused
                .into_iter()
                .map(|number| {
                    let exemption = &rule.exemptions[number];
                    let mut from = match &exemption.from.include {
                        Include::All => "all".to_owned(),
                        Include::AnyOf(patterns) => list(patterns),
                    };
                    if let Some(except) = &exemption.from.except {
                        from = format!("{from} except {}", list(except));
                    }
                    let value = format!("{from} -> {}", list(&exemption.to));
                    error(
                        ErrorCode::UnusedExemption,
                        Some(Role::Exemption),
                        Some(value),
                    )
                })
                .collect());
        }
    }

    Ok(checker.violations(&Scope::new(filters, &index, &selected)))
}

/// The units that a selection has: the subjects of a rule, or the units of an exemption.
struct Selection {
    /// `None`: all units.
    include: Option<Vec<Pattern>>,
    except: Vec<Pattern>,
}

impl Selection {
    /// The patterns of a selection, with their errors (SPEC section 5, checks 2 to 5). The
    /// roles are those of the included patterns and of the exceptions.
    fn new(
        selection: &Subjects,
        [include, except]: [Role; 2],
        facts: &FactSet,
        errors: &mut Vec<RuleError>,
    ) -> Selection {
        Selection {
            include: match &selection.include {
                Include::All => None,
                Include::AnyOf(patterns) => Some(unit_list(patterns, include, facts, errors)),
            },
            except: match &selection.except {
                None => Vec::new(),
                Some(patterns) => unit_list(patterns, except, facts, errors),
            },
        }
    }

    /// Whether the selection has the unit: a pattern matches it exactly, and no exception.
    fn has(&self, unit: &Path) -> bool {
        let included = match &self.include {
            None => true,
            Some(patterns) => patterns.iter().any(|pattern| pattern.matches(unit)),
        };
        included && !self.except.iter().any(|pattern| pattern.matches(unit))
    }
}

/// The patterns of one exemption, with their errors (SPEC section 5, check 13).
fn exemption_patterns(
    exemption: &Exemption,
    facts: &FactSet,
    errors: &mut Vec<RuleError>,
) -> (Selection, Vec<Pattern>) {
    let roles = [Role::ExemptionFrom, Role::ExemptionException];
    let from = Selection::new(&exemption.from, roles, facts, errors);
    if exemption.to.is_empty() {
        errors.push(error(ErrorCode::EmptyList, Some(Role::ExemptionTo), None));
    }
    let to = verified_targets(&exemption.to, Role::ExemptionTo, facts, errors);
    (from, to)
}

/// SPEC 4.13: marks the facts that the exemptions let pass in the index, and returns the
/// numbers of the exemptions that are not used (check 14).
fn exempt_facts(
    filters: &Filters,
    index: &mut Index,
    exemptions: &[(Selection, Vec<Pattern>)],
    reads_references: bool,
) -> Vec<usize> {
    let facts = index.facts;
    let from_selected: Vec<Vec<bool>> = exemptions
        .iter()
        .map(|(from, _)| facts.units.iter().map(|unit| from.has(unit)).collect())
        .collect();
    let mut exempt = vec![false; facts.facts.len()];
    let mut used = vec![false; exemptions.len()];
    for (position, fact) in facts.facts.iter().enumerate() {
        let What::Reference(reference) = &fact.what else {
            continue;
        };
        let unit = index.unit_of_fact(position);
        for (number, (_, to)) in exemptions.iter().enumerate() {
            let from_matches = unit.is_some_and(|u| from_selected[number][u]);
            let lets_pass = from_matches
                && reference
                    .paths()
                    .any(|path| to.iter().any(|pattern| pattern.matches_within(path)));
            if lets_pass {
                exempt[position] = true;
                used[number] |=
                    reads_references && !filters.ignores(&fact.tags) && filters.admits(reference);
            }
        }
    }
    index.set_exempt(exempt);
    (0..exemptions.len())
        .filter(|&number| !used[number])
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Certainty, Declaration, Fact, Reference, Targets};
    use crate::rule::{Demand, Items};

    #[test]
    fn prepared_and_monotonicity_invariants() {
        let mut state: u64 = 0x517C_C1B7_2722_0A95;
        let mut next = |below: usize| {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (state >> 33) as usize % below
        };

        for round in 0..40 {
            let count = 3 + next(6);
            // Vary segment depths so both uniform-depth and variable-depth owner paths run.
            let units: Vec<Path> = (0..count)
                .map(|u| {
                    if round % 2 == 0 || u % 2 == 0 {
                        vec!["crate".to_owned(), format!("m{u}")]
                    } else {
                        vec!["crate".to_owned(), format!("m{u}"), "sub".to_owned()]
                    }
                })
                .collect();
            let declarations: Vec<Declaration> = units
                .iter()
                .enumerate()
                .map(|(u, unit)| {
                    let mut path = unit.clone();
                    path.push(format!("Item{u}"));
                    Declaration {
                        path,
                        name: format!("Item{u}"),
                        unit: unit.clone(),
                        file: format!("src/m{u}.rs"),
                        line: 1,
                        column: 1,
                        end_line: Some(10),
                        tags: Vec::new(),
                        kind: "struct".to_owned(),
                        visibility: "pub".to_owned(),
                        relations: Vec::new(),
                        modifiers: Vec::new(),
                    }
                })
                .collect();
            let items: Vec<Path> = declarations.iter().map(|d| d.path.clone()).collect();
            let mut facts = Vec::new();
            for line in 0..(count * 3) {
                let from = next(count);
                let to = next(count);
                let alias_to = next(count);
                let aliases = if next(3) == 0 && alias_to != to {
                    vec![items[alias_to].clone()]
                } else {
                    Vec::new()
                };
                facts.push(Fact {
                    unit: units[from].clone(),
                    file: format!("src/m{from}.rs"),
                    line: (line + 2) as u32,
                    column: 1,
                    tags: Vec::new(),
                    note: None,
                    item: Some(items[from].clone()),
                    what: What::Reference(Reference {
                        target: items[to].clone(),
                        aliases,
                        kind: "use".to_owned(),
                        certainty: Certainty::Exact,
                        properties: Vec::new(),
                    }),
                });
            }
            let fact_set = FactSet {
                separator: "::".to_owned(),
                units: units.clone(),
                items,
                kinds: vec!["use".to_owned()],
                facts,
                declarations,
                item_kinds: vec!["struct".to_owned()],
                visibilities: vec!["pub".to_owned()],
                ..FactSet::default()
            };
            let prepared = Prepared::new(fact_set.clone());
            let all = Subjects {
                include: Include::All,
                except: None,
            };
            let a = units[0].clone();
            let b = units[1].clone();
            let rules = [
                Rule::new(
                    "not-use-a",
                    all.clone(),
                    Constraint::MustNotUse(Targets {
                        any_of: vec![a.clone()],
                        unverified: Vec::new(),
                    }),
                ),
                Rule::new(
                    "not-use-ab",
                    all.clone(),
                    Constraint::MustNotUse(Targets {
                        any_of: vec![a.clone(), b.clone()],
                        unverified: Vec::new(),
                    }),
                ),
                Rule::new(
                    "only-use-a",
                    all.clone(),
                    Constraint::MustOnlyUse(Targets {
                        any_of: vec![a.clone()],
                        unverified: Vec::new(),
                    }),
                ),
                Rule::new("acyclic", all.clone(), Constraint::MustBeAcyclic(None)),
                Rule::new(
                    "reach-a",
                    all.clone(),
                    Constraint::MustNotReach(Targets {
                        any_of: vec![a.clone()],
                        unverified: Vec::new(),
                    }),
                ),
                Rule::new(
                    "reach-ab",
                    all.clone(),
                    Constraint::MustNotReach(Targets {
                        any_of: vec![a.clone(), b.clone()],
                        unverified: Vec::new(),
                    }),
                ),
                Rule::new(
                    "used-by",
                    Subjects {
                        include: Include::AnyOf(vec![a.clone()]),
                        except: None,
                    },
                    Constraint::MustOnlyBeUsedBy(vec![b.clone()]),
                ),
                Rule::new(
                    "item-used-by",
                    all,
                    Constraint::Items(Items {
                        named: Some(vec!["Item0".to_owned()]),
                        except_named: None,
                        kinds: None,
                        visibilities: None,
                        related: Vec::new(),
                        without_related: Vec::new(),
                        modifiers: None,
                        without_modifiers: None,
                        must: Demand::OnlyUsedBy(vec![b]),
                    }),
                ),
            ];
            for rule in &rules {
                assert_eq!(
                    prepared.evaluate(rule),
                    evaluate(rule, &fact_set),
                    "round {round} rule {}",
                    rule.name
                );
            }
            // Monotonicity: widening `any_of` never drops a violating fact or unit.
            let not_a = prepared.evaluate(&rules[0]).unwrap();
            let not_ab = prepared.evaluate(&rules[1]).unwrap();
            for violation in &not_a {
                assert!(
                    not_ab.iter().any(|found| found.file == violation.file
                        && found.line == violation.line
                        && found.column == violation.column),
                    "round {round}: adding a target hid a MustNotUse violation"
                );
            }
            let reach_a = prepared.evaluate(&rules[4]).unwrap();
            let reach_ab = prepared.evaluate(&rules[5]).unwrap();
            for violation in &reach_a {
                assert!(
                    reach_ab.iter().any(|found| found.unit == violation.unit),
                    "round {round}: adding a target hid a MustNotReach violation"
                );
            }
        }
    }
}
