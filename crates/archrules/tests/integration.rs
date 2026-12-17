//! Consolidated integration tests so Cargo links one binary and runs fixtures in parallel.

mod support;

mod fixtures {
    use std::sync::LazyLock;

    use archrules::Crate;

    pub static APP: LazyLock<Crate> = LazyLock::new(|| {
        Crate::options(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/rust/app"
        ))
        .resolving_members()
        .load()
        .unwrap()
    });

    pub static PLANTED: LazyLock<Crate> = LazyLock::new(|| {
        Crate::options(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/rust/planted"
        ))
        .resolving_members()
        .load()
        .unwrap()
    });
}

mod calls;
mod cfg;
mod custom;
mod custom_graph;
mod custom_items;
mod definitions;
mod dependencies;
mod diagrams;
mod expansions;
mod five_rules;
mod graph_rules;
mod items;
mod lengths;
mod loading;
mod macros;
mod members;
mod modifiers;
mod planted;
mod severity;
mod shapes;
mod workspace;
