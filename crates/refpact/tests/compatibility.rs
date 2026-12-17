use refpact::{any_of, rule};

#[test]
fn old_and_new_imports_share_the_same_types() {
    let check: archrules::Rule = rule("domain")
        .modules(any_of(["crate::domain"]))
        .must_not_use(any_of(["std::fs"]));
    let _: &refpact_core::Rule = check.as_core();
}
