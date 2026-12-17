//! The baseline file. This module and that of the diagram file are the only parts of this
//! crate that write files.

use std::collections::{BTreeMap, HashSet};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::core::{Applied, BaselineEntry, PathFormat, StaleEntry, Violation};

use crate::Failure;

/// A file of violations that the project accepts for now.
///
/// A rule uses a baseline only when it is checked with
/// [`check_with_baseline`](crate::Rule::check_with_baseline). Plain
/// [`check`](crate::Rule::check) never reads one.
///
/// The file is text, one accepted violation per line, without line numbers of the source.
/// Commit it. To write it, run the tests once with `ARCHRULES_BASELINE=update`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Baseline {
    path: PathBuf,
}

/// Tests of one binary run on several threads, and several rules can share one file.
static WRITING: Mutex<()> = Mutex::new(());

/// Counter for unique temporary file names beside a target file.
static PARTIAL_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Maximum wait for another process to finish writing the same file.
const LOCK_TIMEOUT: Duration = Duration::from_secs(30);

/// Held while a file is written, so that two tests do not write one file at the same time.
pub(crate) fn writing() -> std::sync::MutexGuard<'static, ()> {
    WRITING
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A cross-process lock file beside a target file, removed on drop.
pub(crate) struct FileLock {
    path: PathBuf,
}

impl FileLock {
    /// Acquires a cross-process lock file beside `target`.
    pub(crate) fn acquire(target: &Path) -> std::io::Result<FileLock> {
        if let Some(dir) = target.parent().filter(|dir| !dir.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir)?;
        }
        let mut lock = target.to_path_buf().into_os_string();
        lock.push(".lock");
        let lock_path = PathBuf::from(lock);
        let start = Instant::now();
        loop {
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&lock_path)
            {
                Ok(_) => return Ok(FileLock { path: lock_path }),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    if start.elapsed() >= LOCK_TIMEOUT {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            format!(
                                "timed out waiting for lock file {} (remove it if a previous process crashed)",
                                lock_path.display()
                            ),
                        ));
                    }
                    std::hint::spin_loop();
                }
                Err(error) => return Err(error),
            }
        }
    }
}

impl Drop for FileLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Whether the environment variable asks the checks to write their files.
pub(crate) fn update_requested(variable: &str) -> bool {
    std::env::var_os(variable)
        .or_else(|| std::env::var_os(variable.replacen("ARCHRULES_", "REFPACT_", 1)))
        .is_some_and(|value| value == "update")
}

impl Baseline {
    /// The baseline in the file at `path`. A file that does not exist is an empty baseline.
    ///
    /// In a test, use `concat!(env!("CARGO_MANIFEST_DIR"), "/tests/architecture.baseline")`.
    pub fn file(path: impl Into<PathBuf>) -> Baseline {
        Baseline { path: path.into() }
    }

    pub(crate) fn display(&self) -> String {
        self.path.display().to_string()
    }

    fn read(&self) -> Result<Vec<BaselineEntry>, Failure> {
        let text = match std::fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => {
                return Err(Failure::Baseline {
                    message: format!("cannot read {}: {error}", self.display()),
                })
            }
        };
        crate::core::parse_baseline(&text).map_err(|error| Failure::Baseline {
            message: format!(
                "{}:{}: this line of the baseline is not valid",
                self.display(),
                error.line
            ),
        })
    }

    pub(crate) fn apply(&self, rule: &str, violations: Vec<Violation>) -> Result<Applied, Failure> {
        Ok(crate::core::apply_baseline(
            rule,
            violations,
            &self.read()?,
            &PathFormat::plain("::"),
        ))
    }

    /// Replaces the entries of one rule with its current violations.
    pub(crate) fn write(&self, rule: &str, violations: &[Violation]) -> Result<(), Failure> {
        let _guard = writing();
        let _lock = FileLock::acquire(&self.path).map_err(|error| Failure::Baseline {
            message: format!("cannot lock {}: {error}", self.display()),
        })?;
        let mut entries = self.read()?;
        entries.retain(|entry| entry.rule != rule);
        entries.extend(crate::core::baseline_entries(
            violations,
            &PathFormat::plain("::"),
        ));
        write_file(&self.path, &crate::core::format_baseline(&entries)).map_err(|error| {
            Failure::Baseline {
                message: format!("cannot write {}: {error}", self.display()),
            }
        })
    }

    /// Checks that every entry in the baseline belongs to one of `rules`, so that entries of
    /// removed or renamed rules do not stay behind unseen.
    ///
    /// When `ARCHRULES_BASELINE` is `update`, removes entries for unknown rules and returns
    /// `Ok(())`.
    pub fn verify_known_rules<I, S>(&self, rules: I) -> Result<(), Failure>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let known: HashSet<String> = rules.into_iter().map(|r| r.as_ref().to_owned()).collect();
        if update_requested("ARCHRULES_BASELINE") {
            let _guard = writing();
            let _lock = FileLock::acquire(&self.path).map_err(|error| Failure::Baseline {
                message: format!("cannot lock {}: {error}", self.display()),
            })?;
            let mut entries = self.read()?;
            let before = entries.len();
            entries.retain(|entry| known.contains(&entry.rule));
            if entries.len() != before {
                write_file(&self.path, &crate::core::format_baseline(&entries)).map_err(
                    |error| Failure::Baseline {
                        message: format!("cannot write {}: {error}", self.display()),
                    },
                )?;
            }
            return Ok(());
        }
        let entries = self.read()?;
        let mut orphans: BTreeMap<String, Vec<StaleEntry>> = BTreeMap::new();
        for entry in entries {
            if !known.contains(&entry.rule) {
                orphans.entry(entry.rule).or_default().push(StaleEntry {
                    unit: entry.unit,
                    what: entry.what,
                    count: entry.count,
                    found: 0,
                });
            }
        }
        let mut failures: Vec<Failure> = orphans
            .into_iter()
            .map(|(rule, entries)| Failure::StaleBaseline {
                rule,
                file: self.display(),
                entries,
            })
            .collect();
        match failures.len() {
            0 => Ok(()),
            1 => Err(failures.remove(0)),
            _ => Err(Failure::Several(failures)),
        }
    }

    /// Fails the test when the baseline holds entries for rules not in `rules`. See
    /// [`Baseline::verify_known_rules`].
    #[track_caller]
    pub fn check_known_rules<I, S>(&self, rules: I)
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        crate::passes(self.verify_known_rules(rules));
    }
}

/// Writes a file, and the directory of the file when it is not there.
pub(crate) fn write_file(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent().filter(|dir| !dir.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir)?;
    }
    // Written to a unique file beside the target and moved, so that a reader never sees half a
    // file and parallel processes never collide on the same partial path.
    let (partial, mut file) = loop {
        let id = PARTIAL_COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut candidate = path.to_path_buf().into_os_string();
        candidate.push(format!(".partial.{id}"));
        let candidate = PathBuf::from(candidate);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => break (candidate, file),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    };
    if let Err(error) = file.write_all(text.as_bytes()).and_then(|()| file.flush()) {
        drop(file);
        let _ = std::fs::remove_file(&partial);
        return Err(error);
    }
    drop(file);
    if let Err(error) = std::fs::rename(&partial, path) {
        let _ = std::fs::remove_file(&partial);
        return Err(error);
    }
    Ok(())
}
