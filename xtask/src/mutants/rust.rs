//! The Rust suite of `cargo xtask mutants`: copies of the workspace in `target/mutation-*`.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::Duration;

use serde_json::Value;

use super::schemata::{self, Span};
use super::{
    copy_tree, copy_tree_linking, failed_rust_tests, output, output_within, read, say, slashed,
    symlink, tail, write, Mutation, Outcome, Suite,
};

/// Whether `path` is an immutable artifact that can be hard-linked across mutation copies
/// instead of copied byte-for-byte: compiled third-party dependencies in `target/debug/deps`,
/// or kept SCIP/expansion cache files in `target/archrules-index` (which are written atomically
/// via `.part` + rename and never mutated in place).
fn is_immutable_artifact(path: &Path) -> bool {
    let parent_name = path.parent().and_then(|parent| parent.file_name());
    let Some(ext) = path.extension().and_then(|ext| ext.to_str()) else {
        return false;
    };
    if parent_name.is_some_and(|name| name == "archrules-index") {
        return matches!(ext, "scip" | "expansions");
    }
    if !parent_name.is_some_and(|name| name == "deps") {
        return false;
    }
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    name.starts_with("lib")
        && !name.starts_with("libarchrules")
        && matches!(ext, "rlib" | "rmeta" | "so" | "dylib" | "dll")
}

/// What a copy of the workspace needs: the sources of the crates and what their tests read.
/// The copies hold `xtask` because the workspace names it, but they do not build or test it
/// (`--exclude xtask`): it has no detections.
const ENTRIES: [&str; 11] = [
    "Cargo.toml",
    "Cargo.lock",
    "README.md",
    "crates",
    "xtask",
    "conformance",
    "docs",
    "fixtures",
    "packages",
    "skills",
    "context7.json",
];

/// Read-only entries that no Rust mutation modifies, symlinked into each copy in O(1).
const READ_ONLY_ENTRIES: [&str; 4] = ["fixtures", "packages", "skills", "context7.json"];

/// The longest that one test binary may run for one mutation.
const LIMIT: Duration = Duration::from_secs(120);

pub struct Rust {
    root: PathBuf,
    work: PathBuf,
    /// For the name of each test, the crates and test targets that have it, as the
    /// arguments of `cargo test` that select the target.
    targets: HashMap<String, BTreeSet<(String, Vec<String>)>>,
    /// The test binaries of the schemata.
    binaries: Vec<Binary>,
}

/// A test binary that `cargo test --no-run` built.
struct Binary {
    executable: PathBuf,
    /// The directory of its package.
    directory: PathBuf,
    package: String,
    /// The arguments of `cargo test` that select its target.
    selector: Vec<String>,
    tests: Vec<String>,
}

pub struct Fast {
    number: usize,
    test: String,
}

impl Rust {
    pub fn new(root: &Path) -> Self {
        // In the build folder of the repository and not in the temporary folder, which is
        // often small.
        let work = root
            .join("target")
            .join(format!("mutation-{}", std::process::id()));
        let _ = fs::remove_dir_all(&work);
        fs::create_dir_all(&work)
            .unwrap_or_else(|error| panic!("cannot make {}: {error}", work.display()));
        Rust {
            root: root.to_path_buf(),
            work,
            targets: HashMap::new(),
            binaries: Vec::new(),
        }
    }

    fn cargo(copy: &Path, args: &[&str]) -> Command {
        let mut command = Command::new("cargo");
        command
            .args(args)
            .current_dir(copy)
            .env("CARGO_TARGET_DIR", copy.join("target"))
            .env("CARGO_TERM_COLOR", "never");
        command
    }

    /// The test binaries that `cargo test --no-run` built, from its JSON messages, each with
    /// its tests.
    fn binaries(messages: &[Value]) -> Vec<Binary> {
        let built = messages.iter().filter(|message| {
            message["reason"] == "compiler-artifact"
                && message["profile"]["test"] == true
                && message["executable"].is_string()
        });
        built
            .map(|message| {
                let manifest = Path::new(message["manifest_path"].as_str().unwrap_or_default());
                let directory = manifest.parent().unwrap_or(Path::new(".")).to_path_buf();
                let package = directory
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let target = &message["target"];
                let kinds = target["kind"].as_array().cloned().unwrap_or_default();
                let name = target["name"].as_str().unwrap_or_default().to_string();
                let selector = if kinds.iter().any(|kind| kind == "lib") {
                    vec!["--lib".to_string()]
                } else if kinds.iter().any(|kind| kind == "bin") {
                    vec!["--bin".to_string(), name]
                } else {
                    vec!["--test".to_string(), name]
                };
                let executable = PathBuf::from(message["executable"].as_str().unwrap_or_default());
                let tests = Self::tests_of(&executable, &directory);
                Binary {
                    executable,
                    directory,
                    package,
                    selector,
                    tests,
                }
            })
            .collect()
    }

    /// The tests of a test binary.
    fn tests_of(executable: &Path, directory: &Path) -> Vec<String> {
        let (_, listing) = output(
            Command::new(executable)
                .args(["--list", "--format", "terse"])
                .current_dir(directory),
        );
        listing
            .lines()
            .filter_map(|entry| entry.strip_suffix(": test"))
            .map(str::to_string)
            .collect()
    }

    /// Runs one test binary with an optional list of exact test names and `ARCHRULES_MUTANT`.
    fn run_binary(
        binary: &Binary,
        number: Option<usize>,
        exact_tests: &[&str],
        label: Option<&str>,
    ) -> Outcome {
        let mut command = Command::new(&binary.executable);
        if !exact_tests.is_empty() {
            command.arg("--exact").args(exact_tests);
        }
        command
            .current_dir(&binary.directory)
            .env("CARGO_TERM_COLOR", "never")
            .env("CARGO_MANIFEST_DIR", &binary.directory);
        if let Some(number) = number {
            command.env("ARCHRULES_MUTANT", number.to_string());
        }
        let mut outcome = Outcome::default();
        match output_within(&mut command, LIMIT) {
            Some((code, stdout, stderr)) => {
                outcome.code = code;
                outcome.failed.extend(failed_rust_tests(&stdout));
                outcome.output.push_str(&stdout);
                outcome.output.push_str(&stderr);
            }
            None => {
                outcome.code = 1;
                outcome.output.push_str("timed out\n");
                outcome.failed.insert(match label {
                    Some(test) => format!("{test} (timed out)"),
                    None => "timed out".to_string(),
                });
            }
        }
        outcome
    }

    /// Runs the test binaries of the schemata with mutation `number` switched on: only the
    /// exact tests matching `test`, or all binaries when no test matched.
    fn run_binaries(&self, number: usize, test: Option<&str>) -> Outcome {
        let chosen: Vec<(&Binary, Vec<&str>)> = match test {
            Some(test) => self
                .binaries
                .iter()
                .filter_map(|binary| {
                    let matched: Vec<&str> = binary
                        .tests
                        .iter()
                        .filter(|name| self.matches(test, name))
                        .map(String::as_str)
                        .collect();
                    (!matched.is_empty()).then_some((binary, matched))
                })
                .collect(),
            None => self.binaries.iter().map(|b| (b, Vec::new())).collect(),
        };
        let to_run: Vec<(&Binary, Vec<&str>)> = if chosen.is_empty() {
            self.binaries.iter().map(|b| (b, Vec::new())).collect()
        } else {
            chosen
        };
        let mut outcome = Outcome::default();
        for (binary, exact_tests) in to_run {
            let one = Self::run_binary(binary, Some(number), &exact_tests, test);
            if one.code != 0 {
                outcome.code = one.code;
            }
            outcome.failed.extend(one.failed);
            outcome.output.push_str(&one.output);
        }
        outcome
    }

    /// The JSON messages of a build of the tests, and whether it succeeded.
    fn build_tests(copy: &Path) -> (bool, Vec<Value>, String) {
        let (code, text) = output(&mut Self::cargo(
            copy,
            &[
                "test",
                "--workspace",
                "--exclude",
                "xtask",
                "--offline",
                "--no-run",
                "--message-format=json",
            ],
        ));
        let messages = text
            .lines()
            .filter(|line| line.starts_with('{'))
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect();
        (code == 0, messages, text)
    }

    /// The numbers of the mutations whose schemata an error of the build points into.
    fn blamed(
        copy: &Path,
        messages: &[Value],
        spans: &BTreeMap<String, Vec<Span>>,
    ) -> BTreeSet<usize> {
        let mut blamed = BTreeSet::new();
        for message in messages {
            let diagnostic = &message["message"];
            if message["reason"] != "compiler-message" || diagnostic["level"] != "error" {
                continue;
            }
            for span in diagnostic["spans"].as_array().into_iter().flatten() {
                let name = Path::new(span["file_name"].as_str().unwrap_or_default());
                let file = slashed(name.strip_prefix(copy).unwrap_or(name));
                let text = fs::read_to_string(copy.join(&file)).unwrap_or_default();
                let line = span["line_start"].as_u64().unwrap_or(1) as usize;
                let offset: usize = text
                    .split('\n')
                    .take(line - 1)
                    .map(|line| line.len() + 1)
                    .sum();
                for (start, end, numbers) in spans.get(&file).into_iter().flatten() {
                    if *start <= offset && offset <= *end {
                        blamed.extend(numbers);
                    }
                }
            }
        }
        blamed
    }
}

impl Suite for Rust {
    type Copy = PathBuf;
    type Fast = Fast;

    fn name(&self) -> &'static str {
        "rust"
    }

    fn first_copy(&mut self) -> PathBuf {
        let copy = self.work.join("0");
        fs::create_dir_all(&copy)
            .unwrap_or_else(|error| panic!("cannot make {}: {error}", copy.display()));
        for entry in ENTRIES {
            let source = self.root.join(entry);
            if READ_ONLY_ENTRIES.contains(&entry) {
                // No Rust mutation modifies these entries; symlinking avoids copying them and
                // keeps canonical fixture paths matching the warm `target/archrules-index` caches.
                symlink(&source, &copy.join(entry), source.is_dir());
            } else if source.is_dir() {
                copy_tree(
                    &source,
                    &copy.join(entry),
                    &["target", "node_modules"],
                    false,
                );
            } else {
                fs::copy(&source, copy.join(entry))
                    .unwrap_or_else(|error| panic!("cannot copy {}: {error}", source.display()));
            }
        }
        // The dependencies that the repository has built already, so that the first build
        // compiles only the crates of the workspace. Immutable third-party artifacts in `deps`
        // and kept SCIP indices in `archrules-index` are hard-linked rather than copied.
        let built = self.root.join("target").join("debug");
        for part in ["deps", "build", ".fingerprint"] {
            if built.join(part).is_dir() {
                let target = copy.join("target").join("debug").join(part);
                copy_tree_linking(
                    &built.join(part),
                    &target,
                    &[],
                    true,
                    &is_immutable_artifact,
                );
            }
        }
        let scip_cache = self.root.join("target").join("archrules-index");
        if scip_cache.is_dir() {
            copy_tree_linking(
                &scip_cache,
                &copy.join("target").join("archrules-index"),
                &[],
                true,
                &is_immutable_artifact,
            );
        }
        copy
    }

    fn more_copy(&mut self, first: &PathBuf, index: usize) -> PathBuf {
        // The build and warm fixture SCIP indices are copied/hard-linked too, so each copy
        // builds only the mutated crate and skips re-indexing unchanged fixtures.
        let copy = self.work.join(index.to_string());
        copy_tree_linking(first, &copy, &["incremental"], true, &is_immutable_artifact);
        copy
    }

    fn baseline(&mut self, copy: &mut PathBuf) -> Result<(), String> {
        let (built, messages, text) = Self::build_tests(copy);
        if !built {
            return Err(text);
        }
        let binaries = Self::binaries(&messages);
        for binary in &binaries {
            for test in &binary.tests {
                self.targets
                    .entry(test.clone())
                    .or_default()
                    .insert((binary.package.clone(), binary.selector.clone()));
            }
        }
        // Run non-fixture-compiling test binaries and doctests concurrently; run
        // `fixtures_compile` afterwards so its `cargo check` calls do not race with
        // `rust-analyzer scip` indexing the same fixture directories.
        let (compile_binaries, other_binaries): (Vec<&Binary>, Vec<&Binary>) = binaries
            .iter()
            .partition(|binary| binary.selector.iter().any(|s| s == "fixtures_compile"));
        let mut results: Vec<(i32, String)> = thread::scope(|scope| {
            let mut handles = Vec::with_capacity(other_binaries.len() + 1);
            for binary in other_binaries {
                handles.push(scope.spawn(move || {
                    let outcome = Self::run_binary(binary, None, &[], None);
                    (outcome.code, outcome.output)
                }));
            }
            let copy_path = copy.as_path();
            handles.push(scope.spawn(move || {
                output(&mut Self::cargo(
                    copy_path,
                    &[
                        "test",
                        "--doc",
                        "--workspace",
                        "--exclude",
                        "xtask",
                        "--offline",
                    ],
                ))
            }));
            handles
                .into_iter()
                .map(|handle| handle.join().expect("baseline test thread panicked"))
                .collect()
        });
        for binary in compile_binaries {
            let outcome = Self::run_binary(binary, None, &[], None);
            results.push((outcome.code, outcome.output));
        }
        let failed: Vec<String> = results
            .into_iter()
            .filter(|(code, _)| *code != 0)
            .map(|(_, out)| out)
            .collect();
        if !failed.is_empty() {
            return Err(failed.join("\n"));
        }
        Ok(())
    }

    fn matches(&self, test: &str, failure: &str) -> bool {
        test == failure || failure.ends_with(&format!("::{test}"))
    }

    fn schemata(&mut self, first: &PathBuf, chosen: &[Mutation]) -> HashMap<usize, Fast> {
        let copy = self.work.join("schemata");
        copy_tree_linking(first, &copy, &["incremental"], true, &is_immutable_artifact);
        let mut by_file: BTreeMap<String, Vec<(usize, String, String)>> = BTreeMap::new();
        let mut number_of = BTreeMap::new();
        for (index, mutation) in chosen.iter().enumerate() {
            let text = read(&first.join(&mutation.file));
            if text.matches(mutation.find.as_str()).count() == 1 {
                number_of.insert(index, index + 1);
                by_file.entry(mutation.file.clone()).or_default().push((
                    index + 1,
                    mutation.find.clone(),
                    mutation.replace.clone(),
                ));
            }
        }

        let mut excluded = BTreeSet::new();
        let mut executables = None;
        for _ in 0..6 {
            let mut spans = BTreeMap::new();
            let mut crates = BTreeSet::new();
            for (file, mutations) in &by_file {
                let original = read(&first.join(file));
                let active: Vec<_> = mutations
                    .iter()
                    .filter(|(number, ..)| !excluded.contains(number))
                    .cloned()
                    .collect();
                let (bodies, outside) = schemata::plan(&original, &active);
                excluded.extend(outside);
                let (text, file_spans) =
                    schemata::rewrite(&original, &bodies, schemata::rust_branch);
                write(&copy.join(file), &text);
                spans.insert(file.clone(), file_spans);
                if !bodies.is_empty() {
                    crates.insert(file.split("/src/").next().unwrap_or_default().to_string());
                }
            }
            for krate in &crates {
                write(&copy.join(krate).join("mutant.rs"), schemata::MACRO);
                let lib_file = format!("{krate}/src/lib.rs");
                let current = if by_file.contains_key(&lib_file) {
                    read(&copy.join(&lib_file))
                } else {
                    read(&first.join(&lib_file))
                };
                write(&copy.join(&lib_file), &schemata::include_macro(&current));
            }
            let (built, messages, text) = Self::build_tests(&copy);
            if built {
                executables = Some(messages);
                break;
            }
            // The mutations in a body that an error points into are built alone, each in a
            // copy of its own.
            let blamed = Self::blamed(&copy, &messages, &spans);
            if blamed.is_empty() {
                say(&format!(
                    "note      rust: the schemata do not build; every mutation is built on its own\n{}",
                    tail(&text, 1500)
                ));
                return HashMap::new();
            }
            excluded.extend(blamed);
        }
        let Some(messages) = executables else {
            return HashMap::new();
        };

        // Which binary has each test, and the tests that fail with no mutation: a mutation
        // that names one of them is built on its own. Only the tests actually referenced by
        // active schemata mutations need to be checked here, and their binaries run in parallel.
        self.binaries = Self::binaries(&messages);
        let needed: Vec<(&Binary, Vec<&str>)> = self
            .binaries
            .iter()
            .filter_map(|binary| {
                let tests: Vec<&str> = binary
                    .tests
                    .iter()
                    .filter(|name| {
                        number_of.iter().any(|(index, number)| {
                            !excluded.contains(number) && self.matches(&chosen[*index].test, name)
                        })
                    })
                    .map(String::as_str)
                    .collect();
                (!tests.is_empty()).then_some((binary, tests))
            })
            .collect();
        let unreliable: BTreeSet<String> = thread::scope(|scope| {
            let handles: Vec<_> = needed
                .iter()
                .map(|(binary, tests)| {
                    scope.spawn(move || Self::run_binary(binary, Some(0), tests, None).failed)
                })
                .collect();
            let mut failed = BTreeSet::new();
            for handle in handles {
                failed.extend(handle.join().expect("schemata check thread panicked"));
            }
            failed
        });
        let mut fast = HashMap::new();
        for (index, number) in number_of {
            let test = &chosen[index].test;
            let fails_already = unreliable.iter().any(|failure| self.matches(test, failure));
            if !excluded.contains(&number) && !fails_already {
                let test = test.clone();
                fast.insert(index, Fast { number, test });
            }
        }
        say(&format!(
            "note      rust: {} of {} mutations run as schemata",
            fast.len(),
            chosen.len()
        ));
        fast
    }

    fn run_fast(&self, fast: &Fast) -> Outcome {
        self.run_binaries(fast.number, Some(&fast.test))
    }

    fn run(&self, copy: &mut PathBuf, test: &str, _file: &str) -> Outcome {
        let mut by_target: BTreeMap<(String, Vec<String>), Vec<&str>> = BTreeMap::new();
        for (name, places) in &self.targets {
            if self.matches(test, name) {
                for place in places {
                    by_target.entry(place.clone()).or_default().push(name);
                }
            }
        }
        let mut commands: Vec<Command> = by_target
            .iter()
            .map(|((package, selector), exact_tests)| {
                let mut args = vec!["test", "--offline", "--no-fail-fast", "-p", package];
                args.extend(selector.iter().map(String::as_str));
                args.extend(["--", "--exact"]);
                args.extend(exact_tests.iter().copied());
                Self::cargo(copy, &args)
            })
            .collect();
        if commands.is_empty() {
            commands.push(Self::cargo(
                copy,
                &[
                    "test",
                    "--workspace",
                    "--exclude",
                    "xtask",
                    "--offline",
                    "--no-fail-fast",
                ],
            ));
        }
        let mut outcome = Outcome::default();
        for command in &mut commands {
            let (code, text) = output(command);
            outcome.code |= code;
            outcome.failed.extend(failed_rust_tests(&text));
            outcome.output.push_str(&text);
        }
        outcome
    }

    fn close(&mut self, _copies: Vec<PathBuf>) {
        let _ = fs::remove_dir_all(&self.work);
    }
}
