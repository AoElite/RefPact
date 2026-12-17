//! Keeps the Rust examples of the README and of the documents in `docs/` under test.
//!
//! `readme_examples.md` holds every Rust example of these documents with the lines that an
//! example needs to compile. The crate includes that file as documentation, so `cargo test`
//! compiles each example. This test fails when the file is not what the documents give.
//!
//! To write the file again after a change to a document:
//!
//! ```sh
//! ARCHRULES_UPDATE_README_EXAMPLES=1 cargo test -p archrules --test readme_examples
//! ```
//!
//! It also keeps the documents for coding agents, `skills/archrules/SKILL.md` and
//! `context7.json`, to what the code and the guides have.

use std::fs;
use std::path::Path;

/// The lines that come before each example. Rustdoc does not show a line that starts with `#`.
const SETUP: &str = "\
# #![allow(unused, dead_code)]
# use archrules::*;
# let app = Crate::load(env!(\"CARGO_MANIFEST_DIR\")).unwrap();
";

/// The Rust examples of a markdown text, in order.
fn rust_examples(markdown: &str) -> Vec<String> {
    let mut examples = Vec::new();
    let mut current: Option<String> = None;
    for line in markdown.lines() {
        match &mut current {
            None if line == "```rust" => current = Some(String::new()),
            None => {}
            Some(_) if line == "```" => examples.extend(current.take()),
            Some(example) => {
                example.push_str(line);
                example.push('\n');
            }
        }
    }
    assert!(current.is_none(), "a document ends inside a Rust example");
    examples
}

/// The documents with examples: the README, then the files of `docs/` in the order of their
/// names. Each is the path from the root of the repository and the text.
fn documents() -> Vec<(String, String)> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut names = vec![String::from("README.md")];
    let mut docs: Vec<String> = fs::read_dir(root.join("docs"))
        .expect("docs is read")
        .map(|entry| {
            entry
                .expect("readable entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .filter(|name| name.ends_with(".md"))
        .map(|name| format!("docs/{name}"))
        .collect();
    docs.sort();
    names.extend(docs);
    names
        .into_iter()
        .map(|name| {
            let text = fs::read_to_string(root.join(&name)).expect("the document is read");
            (name, text)
        })
        .collect()
}

/// The file that the crate includes: each example after the setup lines.
fn expected(documents: &[(String, String)]) -> String {
    let mut text = String::from(
        "The Rust examples of the README and of `docs/`. `tests/readme_examples.rs` makes this file. Do not edit it.\n",
    );
    for (name, document) in documents {
        examples_of(name, document, &mut text);
    }
    text
}

/// Adds the examples of one document.
fn examples_of(name: &str, document: &str, text: &mut String) {
    for (index, example) in rust_examples(document).iter().enumerate() {
        text.push_str(&format!(
            "\n{name}, example {}:\n\n```no_run\n{SETUP}",
            index + 1
        ));
        for line in example.lines() {
            // Without the test harness the compiler removes a `#[test]` function before it
            // checks it, so the attribute is left out.
            if line.trim() != "#[test]" {
                text.push_str(line);
                text.push('\n');
            }
        }
        text.push_str("```\n");
    }
}

#[test]
fn the_examples_file_is_what_the_readme_gives() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let file = dir.join("tests/readme_examples.md");
    let expected = expected(&documents());
    if std::env::var_os("ARCHRULES_UPDATE_README_EXAMPLES").is_some() {
        fs::write(&file, &expected).expect("the examples file is written");
    }
    let found = fs::read_to_string(&file).unwrap_or_default();
    assert!(
        found == expected,
        "tests/readme_examples.md is not what the documents give. Write it again with\n\
         ARCHRULES_UPDATE_README_EXAMPLES=1 cargo test -p archrules --test readme_examples"
    );
}

#[test]
fn the_documents_have_rust_examples() {
    let counts: Vec<(String, usize)> = documents()
        .iter()
        .map(|(name, text)| (name.clone(), rust_examples(text).len()))
        .collect();
    let of = |name: &str| {
        counts
            .iter()
            .find(|(found, _)| found == name)
            .map_or(0, |(_, count)| *count)
    };
    assert!(
        of("README.md") >= 7,
        "the README lost Rust examples, or their fence changed: {counts:?}"
    );
    assert!(
        of("docs/rust.md") >= 9,
        "docs/rust.md lost Rust examples, or their fence changed: {counts:?}"
    );
}

#[test]
fn an_example_is_taken_from_its_fence_only() {
    let examples = rust_examples(
        "text\n```rust\nlet a = 1;\n```\n```ts\nlet b = 2;\n```\n```rust\nlet c = 3;\n```\n",
    );
    assert_eq!(examples, ["let a = 1;\n", "let c = 3;\n"]);
}

/// The code spans of a markdown text outside its fences. Each has whether it is in bold.
fn code_spans(markdown: &str) -> Vec<(String, bool)> {
    let mut spans = Vec::new();
    let mut fenced = false;
    for line in markdown.lines() {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            continue;
        }
        // The parts at an odd index are between two backticks.
        let parts: Vec<&str> = line.split('`').collect();
        for index in (1..parts.len().saturating_sub(1)).step_by(2) {
            let bold = parts[index - 1].ends_with("**") && parts[index + 1].starts_with("**");
            spans.push((parts[index].to_string(), bold));
        }
    }
    spans
}

/// The text of every file below a directory that has the extension.
fn source_of(dir: &Path, extension: &str) -> String {
    let mut text = String::new();
    let mut dirs = vec![dir.to_path_buf()];
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(&dir).expect("the directory is read") {
            let path = entry.expect("readable entry").path();
            if path.is_dir() {
                dirs.push(path);
            } else if path.extension().is_some_and(|found| found == extension) {
                text.push_str(&fs::read_to_string(&path).expect("the file is read"));
            }
        }
    }
    text
}

/// A word that names a function, a method or a variable of the environment: it has `_`, or a
/// capital letter after the first letter.
fn is_name(word: &str) -> bool {
    !word.is_empty()
        && word.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        && (word.contains('_') || word.chars().skip(1).any(|c| c.is_ascii_uppercase()))
}

#[test]
fn the_documents_for_agents_name_what_exists() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let read = |name: &str| {
        fs::read_to_string(root.join(name)).unwrap_or_else(|_| panic!("{name} is read"))
    };
    let core = source_of(&root.join("crates/archrules-core/src"), "rs");
    let rust = source_of(&root.join("crates/archrules/src"), "rs");
    let typescript = source_of(&root.join("packages/archrules/src"), "ts");
    let guides = [read("docs/rust.md"), read("docs/typescript.md")];
    // A variable of the environment is in the code. A name with `_` is a function of the
    // crate, and another name is a function of the package.
    let declared = |name: &str| {
        if !name.chars().any(|c| c.is_ascii_lowercase()) {
            rust.contains(name)
        } else if name.contains('_') {
            rust.contains(&format!("fn {name}"))
        } else {
            typescript.contains(&format!("{name}("))
        }
    };

    // The skill. A span in bold is a line of a report, a name is declared, and each other
    // span is text of a guide. A span with `/` or `<` is a path or has a part to fill in.
    let skill = read("skills/archrules/SKILL.md");
    let (mut reports, mut names) = (0, 0);
    for (span, bold) in code_spans(&skill) {
        if span.contains('/') || span.contains('<') {
            continue;
        }
        let found = if bold {
            reports += 1;
            core.contains(&span)
        } else if is_name(&span) {
            names += 1;
            declared(&span)
        } else {
            guides.iter().any(|guide| guide.contains(&span))
        };
        assert!(
            found,
            "the skill has `{span}`, which the code and the guides do not have"
        );
    }
    assert!(
        reports >= 3 && names >= 4,
        "the skill lost code spans, or their form changed: {reports} lines of a report, {names} names"
    );

    // The command of the skill prints the sections whose heading has a word. Each word that
    // the skill gives selects one section of each guide.
    for word in ["vocabulary", "limits"] {
        assert!(skill.contains(word), "the skill does not give `{word}`");
        for guide in &guides {
            let sections = guide
                .lines()
                .filter(|line| line.starts_with('#') && line.to_lowercase().contains(word))
                .count();
            assert_eq!(
                sections, 1,
                "`{word}` does not select one section of a guide"
            );
        }
    }

    // The guides that the command reads are in the crate and in the package.
    for (packaged, guide) in [
        ("crates/archrules/docs/rust.md", "docs/rust.md"),
        ("packages/archrules/docs/rust.md", "docs/rust.md"),
        (
            "packages/archrules/docs/typescript.md",
            "docs/typescript.md",
        ),
    ] {
        assert!(read(packaged) == read(guide), "{packaged} is not {guide}");
    }
    assert!(skill.contains("/docs/rust.md") && skill.contains("archrules/docs/typescript.md"));
    assert!(read("crates/archrules/Cargo.toml").contains("\"docs/rust.md\""));
    let package: serde_json::Value = serde_json::from_str(&read("packages/archrules/package.json"))
        .expect("package.json is JSON");
    assert!(
        package["files"]
            .as_array()
            .is_some_and(|files| files.iter().any(|file| file == "docs")),
        "the package does not have the guides"
    );

    // context7.json. Each name in a rule is declared, and each folder and file is there.
    let context7: serde_json::Value =
        serde_json::from_str(&read("context7.json")).expect("context7.json is JSON");
    let strings = |key: &str| -> Vec<String> {
        context7[key]
            .as_array()
            .unwrap_or_else(|| panic!("context7.json has `{key}`"))
            .iter()
            .map(|value| value.as_str().expect("a string").to_string())
            .collect()
    };
    let mut names = 0;
    for rule in strings("rules") {
        for word in rule.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
            if is_name(word) {
                names += 1;
                assert!(
                    declared(word),
                    "context7.json has `{word}`, which the code does not have"
                );
            }
        }
    }
    assert!(
        names >= 3,
        "the rules of context7.json lost their names: {names}"
    );
    let folders = strings("folders");
    for folder in &folders {
        assert!(
            root.join(folder).is_dir(),
            "context7.json reads `{folder}`, which is no folder"
        );
    }
    for file in strings("excludeFiles") {
        assert!(
            folders
                .iter()
                .any(|folder| root.join(folder).join(&file).is_file()),
            "context7.json leaves out `{file}`, which no folder has"
        );
    }
}
