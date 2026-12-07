//! The constraints that look at one fact at a time (SPEC 4.2 to 4.4, 4.6 and 4.11).

use crate::check::{Checker, NoReferences, Scope, Seen, Setup};
use crate::cycles;
use crate::error::{ErrorCode, Role};
use crate::model::{RawPattern, Targets};
use crate::pattern::{Path, Pattern};
use crate::violation::{Detail, Violation};

/// The detail of a use of `hit` by a reference.
fn uses(hit: &Path, seen: &Seen) -> Detail {
    let reference = seen.reference;
    Detail::Uses {
        item: None,
        target: hit.clone(),
        written: (hit != &reference.target).then(|| reference.target.clone()),
        kind: reference.kind.clone(),
        certainty: reference.certainty,
    }
}

/// One violation for each reference of a subject that `breaks` gives a detail for.
fn each_reference(scope: &Scope, breaks: impl Fn(&Seen) -> Option<Detail>) -> Vec<Violation> {
    scope
        .references()
        .filter(|seen| scope.selects(seen.unit))
        .filter_map(|seen| Some(scope.violation_at(seen.fact, breaks(&seen)?)))
        .collect()
}

/// SPEC 4.2: no reference may lead to one of the targets, outside its own unit.
pub(crate) fn not_use<'c>(targets: &'c Targets, setup: &mut Setup) -> Box<dyn Checker + 'c> {
    let targets = setup.targets(targets);
    Box::new(move |scope: &Scope<'_>| -> Vec<Violation> {
        each_reference(scope, |seen| Some(uses(scope.hit(seen, &targets)?, seen)))
    })
}

/// SPEC 4.3: every reference must lead to one of the targets, or stay inside its own unit.
pub(crate) fn only_use<'c>(targets: &'c Targets, setup: &mut Setup) -> Box<dyn Checker + 'c> {
    let targets = setup.targets(targets);
    Box::new(move |scope: &Scope<'_>| -> Vec<Violation> {
        each_reference(scope, |seen| {
            let allowed = scope.owners(seen).any(|(path, owner)| {
                owner == Some(seen.unit)
                    || targets.iter().any(|pattern| pattern.matches_within(path))
            });
            if allowed {
                return None;
            }
            let reference = seen.reference;
            Some(Detail::Uses {
                item: None,
                target: reference.target.clone(),
                written: None,
                kind: reference.kind.clone(),
                certainty: reference.certainty,
            })
        })
    })
}

/// SPEC 4.4: the units must not contain one of the markers.
pub(crate) fn not_contain<'c>(markers: &'c [String], setup: &mut Setup) -> Box<dyn Checker + 'c> {
    setup.markers(markers);
    Box::new(NoReferences(move |scope: &Scope<'_>| -> Vec<Violation> {
        scope
            .markers()
            .filter(|seen| markers.iter().any(|marker| marker == seen.marker))
            .map(|seen| {
                let detail = Detail::Contains {
                    marker: seen.marker.to_owned(),
                };
                scope.violation_at(seen.fact, detail)
            })
            .collect()
    }))
}

/// SPEC 4.6: no reference may lead from one slice to another slice.
pub(crate) fn independent<'c>(
    slices: &'c [RawPattern],
    setup: &mut Setup,
) -> Box<dyn Checker + 'c> {
    let slices = setup.slices(slices);
    cycles::at_least_two_nodes(Some(&slices), setup);
    Box::new(move |scope: &Scope<'_>| -> Vec<Violation> {
        let units = &scope.facts().units;
        let slice_of_unit: Vec<Option<&[String]>> = units
            .iter()
            .enumerate()
            .map(|(unit, path)| scope.selects(unit).then(|| slices.of(path)).flatten())
            .collect();
        each_reference(scope, |seen| {
            let own = slice_of_unit[seen.unit]?;
            let (hit, _) = scope.owners(seen).find(|(_, owner)| {
                owner
                    .and_then(|owner| slice_of_unit[owner])
                    .is_some_and(|other| other != own)
            })?;
            Some(uses(hit, seen))
        })
    })
}

/// SPEC 4.11: the references to the protected units from units that are neither protected
/// nor users.
pub(crate) fn only_used_by<'c>(
    users: &'c [RawPattern],
    setup: &mut Setup,
) -> Box<dyn Checker + 'c> {
    let users: Vec<Pattern> = setup.units(users, Role::User);
    Box::new(move |scope: &Scope<'_>| -> Vec<Violation> {
        let is_user: Vec<bool> = scope
            .facts()
            .units
            .iter()
            .map(|unit| users.iter().any(|user| user.matches(unit)))
            .collect();
        scope
            .references()
            .filter(|seen| !scope.selects(seen.unit) && !is_user[seen.unit])
            .filter_map(|seen| {
                let (hit, _) = scope
                    .owners(&seen)
                    .find(|(_, owner)| owner.is_some_and(|owner| scope.selects(owner)))?;
                Some(scope.violation_at(seen.fact, uses(hit, &seen)))
            })
            .collect()
    })
}

/// Code outside a slice may only refer to units of that slice through one of its entry units.
/// References inside the same slice are allowed, and references that enter the slice through an
/// entry unit (such as a barrel file or re-exporting module) are allowed even when their
/// resolved alias points to an internal unit of that slice.
pub(crate) fn only_entered_through<'c>(
    slices: &'c [RawPattern],
    entries: &'c [RawPattern],
    setup: &mut Setup,
) -> Box<dyn Checker + 'c> {
    let slices = setup.slices(slices);
    let entries = setup.units(entries, Role::Entry);
    let units = &setup.facts().units;
    let is_entry: Vec<bool> = units
        .iter()
        .map(|unit| entries.iter().any(|entry| entry.matches(unit)))
        .collect();
    if !setup.has_errors() {
        let slice_of: Vec<Option<&[String]>> = units
            .iter()
            .enumerate()
            .map(|(unit, path)| setup.selects(unit).then(|| slices.of(path)).flatten())
            .collect();
        // The rule can fail only if at least one slice has an internal (non-entry) unit AND
        // there is at least one unit outside that slice that could refer to it.
        let can_fail = slice_of.iter().enumerate().any(|(unit, slice)| {
            let Some(slice) = slice else {
                return false;
            };
            !is_entry[unit]
                && slice_of
                    .iter()
                    .any(|other| other.map_or(true, |other| other != *slice))
        });
        if !can_fail {
            setup.error(ErrorCode::NoSubjects, None, None);
        }
    }
    Box::new(move |scope: &Scope<'_>| -> Vec<Violation> {
        let units = &scope.facts().units;
        let slice_of_unit: Vec<Option<&[String]>> = units
            .iter()
            .enumerate()
            .map(|(unit, path)| scope.selects(unit).then(|| slices.of(path)).flatten())
            .collect();
        scope
            .references()
            .filter_map(|seen| {
                let caller_slice = slice_of_unit[seen.unit];
                let (hit, _) = scope.owners(&seen).find(|(_, owner)| {
                    let Some(owner) = *owner else {
                        return false;
                    };
                    let Some(target_slice) = slice_of_unit[owner] else {
                        return false;
                    };
                    if Some(target_slice) == caller_slice || is_entry[owner] {
                        return false;
                    }
                    // Entering through a barrel or re-export that is an entry of this slice is allowed.
                    let entered_via_entry = scope.owners(&seen).any(|(_, other)| {
                        other.is_some_and(|other| {
                            slice_of_unit[other] == Some(target_slice) && is_entry[other]
                        })
                    });
                    !entered_via_entry
                })?;
                Some(scope.violation_at(seen.fact, uses(hit, &seen)))
            })
            .collect()
    })
}
