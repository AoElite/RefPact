//! The checks of patterns and of lists that more than one kind of rule makes (SPEC section
//! 5). A check reaches them through [`crate::Setup`].

use crate::error::{ErrorCode, Role, RuleError};
use crate::model::{FactSet, RawPattern, Targets};
use crate::pattern::{print_path, Pattern};

pub(crate) fn error(code: ErrorCode, role: Option<Role>, value: Option<String>) -> RuleError {
    RuleError { code, role, value }
}

/// A pattern of a rule as an error prints it: in the path format of the fact set (SPEC
/// section 3), so that the text is the pattern as the rule was written.
pub(crate) fn pattern_text(raw: &[String], facts: &FactSet) -> String {
    print_path(
        raw,
        &facts.separator,
        &facts.attached_prefixes,
        &facts.hidden_prefixes,
    )
}

/// Target patterns that are checked for existence (SPEC 5.1), with their errors.
pub(crate) fn verified_targets(
    patterns: &[RawPattern],
    role: Role,
    facts: &FactSet,
    errors: &mut Vec<RuleError>,
) -> Vec<Pattern> {
    let mut valid = Vec::new();
    for raw in patterns {
        match Pattern::new(raw) {
            None => errors.push(invalid_pattern(raw, role, facts)),
            Some(pattern) => {
                let missing = if is_internal(&pattern, facts) {
                    !is_grounded(&pattern, facts)
                } else {
                    is_closed_without_item(raw, facts)
                };
                if missing {
                    errors.push(error(
                        ErrorCode::PatternMatchesNothing,
                        Some(role),
                        Some(pattern_text(raw, facts)),
                    ));
                }
                valid.push(pattern);
            }
        }
    }
    valid
}

pub(crate) fn is_internal(pattern: &Pattern, facts: &FactSet) -> bool {
    match pattern.literal_head() {
        Some(head) => facts
            .units
            .iter()
            .any(|unit| unit.first().map(String::as_str) == Some(head)),
        None => false,
    }
}

fn is_grounded(pattern: &Pattern, facts: &FactSet) -> bool {
    facts
        .units
        .iter()
        .chain(&facts.items)
        .any(|path| pattern.matches_within(path))
        || facts
            .items
            .iter()
            .any(|item| item.len() < pattern.len() && pattern.literal_prefix_is(item))
}

/// The prefix of `path` before the first attached segment (SPEC section 3), such as `#export`.
fn before_attached<'a>(path: &'a [String], attached: &[String]) -> &'a [String] {
    if attached.is_empty() {
        return path;
    }
    let end = path
        .iter()
        .enumerate()
        .skip(1)
        .find(|(_, segment)| {
            attached
                .iter()
                .any(|prefix| segment.starts_with(prefix.as_str()))
        })
        .map_or(path.len(), |(index, _)| index);
    &path[..end]
}

/// True when a pattern of `closed` covers the start of the pattern and no item has that
/// start (SPEC 5.1). `closed` says that `items` holds every path that it matches, so the
/// pattern then names nothing.
fn is_closed_without_item(raw: &[String], facts: &FactSet) -> bool {
    facts.closed.iter().any(|closed| {
        // Most closed patterns are about another first segment: no pattern is made for them.
        let near = closed
            .first()
            .is_some_and(|head| raw.first() == Some(head) || head.contains('*'));
        if !near {
            return false;
        }
        if closed.last().map(String::as_str) == Some("**") {
            let target = before_attached(raw, &facts.attached_prefixes);
            let (Some(cover), Some(start)) = (Pattern::new(closed), Pattern::new(target)) else {
                return false;
            };
            return cover.matches(target)
                && !facts.items.iter().any(|item| {
                    let item = before_attached(item, &facts.attached_prefixes);
                    start.matches_within(item)
                });
        }
        let length = closed.len();
        if raw.len() < length || raw[..length].iter().any(|segment| segment == "**") {
            return false;
        }
        let (Some(cover), Some(start)) = (Pattern::new(closed), Pattern::new(&raw[..length]))
        else {
            return false;
        };
        // The closed pattern matches the segments as text. Its `*` then stands for every
        // text that a `*` of the segment can be, so it covers all that the start matches.
        cover.matches(&raw[..length])
            && !facts
                .items
                .iter()
                .any(|item| item.len() >= length && start.matches(&item[..length]))
    })
}

pub(crate) fn unit_patterns(
    patterns: &[RawPattern],
    role: Role,
    facts: &FactSet,
    errors: &mut Vec<RuleError>,
) -> Vec<Pattern> {
    let mut valid = Vec::new();
    for raw in patterns {
        match Pattern::new(raw) {
            None => errors.push(invalid_pattern(raw, role, facts)),
            Some(pattern) => {
                if !facts.units.iter().any(|unit| pattern.matches(unit)) {
                    errors.push(error(
                        ErrorCode::PatternMatchesNothing,
                        Some(role),
                        Some(pattern_text(raw, facts)),
                    ));
                }
                valid.push(pattern);
            }
        }
    }
    valid
}

/// Unit patterns of a list that must not be empty, with their errors.
pub(crate) fn unit_list(
    patterns: &[RawPattern],
    role: Role,
    facts: &FactSet,
    errors: &mut Vec<RuleError>,
) -> Vec<Pattern> {
    if patterns.is_empty() {
        errors.push(error(ErrorCode::EmptyList, Some(role), None));
    }
    unit_patterns(patterns, role, facts, errors)
}

pub(crate) fn invalid_pattern(raw: &[String], role: Role, facts: &FactSet) -> RuleError {
    error(
        ErrorCode::InvalidPattern,
        Some(role),
        Some(pattern_text(raw, facts)),
    )
}

pub(crate) fn unknown_values(
    values: &[String],
    known: &[String],
    code: ErrorCode,
    role: Role,
    errors: &mut Vec<RuleError>,
) {
    for value in values {
        if !known.contains(value) {
            errors.push(error(code, Some(role), Some(value.clone())));
        }
    }
}

/// The targets of a rule about uses, with their errors (SPEC section 5, checks 7 to 9).
pub(crate) fn use_targets(
    targets: &Targets,
    facts: &FactSet,
    errors: &mut Vec<RuleError>,
) -> Vec<Pattern> {
    let mut valid = Vec::new();
    if targets.any_of.is_empty() && targets.unverified.is_empty() {
        errors.push(error(ErrorCode::EmptyList, Some(Role::Target), None));
    }
    valid.extend(verified_targets(
        &targets.any_of,
        Role::Target,
        facts,
        errors,
    ));
    for raw in &targets.unverified {
        match Pattern::new(raw) {
            None => errors.push(invalid_pattern(raw, Role::UnverifiedTarget, facts)),
            Some(pattern) => valid.push(pattern),
        }
    }
    valid
}
