/** The baseline file. */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { baselineEntries, formatBaseline, parseBaseline, renderStale } from "./core/index.ts";
import type { BaselineEntry, PathFormat, StaleEntry, Violation } from "./core/index.ts";
import { passes } from "./errors.ts";
import type { Failure } from "./errors.ts";

const LOCK_TIMEOUT_MS = 30_000;
const LOCK_SLEEP_MS = 10;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
let partialCounter = 0;

/**
 * Runs `work` while holding a cross-process lock file beside `file`, so parallel test
 * workers sharing a baseline or diagram file never overwrite each other's updates.
 *
 * @internal
 */
export function withFileLock<T>(file: string, work: () => T): T {
  mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = openSync(lock, "wx");
      closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for lock file ${lock} (remove it if a previous process crashed)`);
      }
      Atomics.wait(SLEEP_BUFFER, 0, 0, LOCK_SLEEP_MS);
    }
  }
  try {
    return work();
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * A file of violations that the project accepts for now.
 *
 * A rule uses a baseline only when it is checked with `checkWithBaseline`. Plain `check`
 * never reads one.
 *
 * The file is text, one accepted violation per line, without line numbers of the source.
 * Commit it. To write it, run the tests once with `ARCHRULES_BASELINE=update`.
 */
export class Baseline {
  /** The absolute path of the file. */
  readonly file: string;

  /** @internal */
  constructor(file: string) {
    this.file = path.resolve(file);
  }

  /** @internal The entries, or the reason why the file cannot be read. A file that is not there is empty. */
  read(): readonly BaselineEntry[] | Failure {
    if (!existsSync(this.file)) {
      return [];
    }
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      return { type: "baseline", message: `archrules: cannot read ${this.file}: ${(error as Error).message}` };
    }
    const parsed = parseBaseline(text);
    if (!parsed.ok) {
      return { type: "baseline", message: `${this.file}:${parsed.line}: this line of the baseline is not valid` };
    }
    return parsed.entries;
  }

  /** @internal Replaces the entries of one rule with its current violations. */
  write(rule: string, violations: readonly Violation[], format: PathFormat): Failure | undefined {
    try {
      return withFileLock(this.file, () => {
        const entries = this.read();
        if (!Array.isArray(entries)) {
          return entries as Failure;
        }
        const kept = (entries as readonly BaselineEntry[]).filter((entry) => entry.rule !== rule);
        writeFile(this.file, formatBaseline([...kept, ...baselineEntries(violations, format)]));
        return undefined;
      });
    } catch (error) {
      return { type: "baseline", message: `archrules: cannot write ${this.file}: ${(error as Error).message}` };
    }
  }

  /**
   * Checks that every entry in the baseline belongs to one of `rules`, so that entries of
   * removed or renamed rules do not stay behind unseen.
   *
   * When `ARCHRULES_BASELINE` is `update`, removes entries for unknown rules and returns
   * `undefined`.
   */
  verifyKnownRules(rules: Iterable<string>): Failure | undefined {
    const known = new Set(rules);
    if (updateRequested("ARCHRULES_BASELINE")) {
      try {
        return withFileLock(this.file, () => {
          const entries = this.read();
          if (!Array.isArray(entries)) {
            return entries as Failure;
          }
          const kept = (entries as readonly BaselineEntry[]).filter((entry) => known.has(entry.rule));
          if (kept.length !== entries.length) {
            writeFile(this.file, formatBaseline(kept));
          }
          return undefined;
        });
      } catch (error) {
        return { type: "baseline", message: `archrules: cannot write ${this.file}: ${(error as Error).message}` };
      }
    }
    const entries = this.read();
    if (!Array.isArray(entries)) {
      return entries as Failure;
    }
    const orphans = new Map<string, StaleEntry[]>();
    for (const entry of entries as readonly BaselineEntry[]) {
      if (!known.has(entry.rule)) {
        let list = orphans.get(entry.rule);
        if (list === undefined) {
          list = [];
          orphans.set(entry.rule, list);
        }
        list.push({ unit: entry.unit, what: entry.what, count: entry.count, found: 0 });
      }
    }
    const failures: Failure[] = [...orphans.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([rule, stale]) => ({
        type: "stale-baseline",
        rule,
        file: this.file,
        entries: stale,
        message: renderStale(rule, this.file, stale),
      }));
    if (failures.length <= 1) {
      return failures[0];
    }
    return { type: "several", failures, message: failures.map((f) => f.message).join("\n") };
  }

  /**
   * Throws an {@link ArchitectureError} when the baseline holds entries for rules not in
   * `rules`. See {@link Baseline.verifyKnownRules}.
   */
  checkKnownRules(rules: Iterable<string>): void {
    passes(this.verifyKnownRules(rules));
  }
}

/** Whether the environment variable asks the checks to write their files. @internal */
export function updateRequested(variable: string): boolean {
  return (process.env[variable] ?? process.env[variable.replace(/^ARCHRULES_/, "REFPACT_")]) === "update";
}

/** Writes a file, and the directory of the file when it is not there. @internal */
export function writeFile(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  // Written to a unique file beside the target and moved, so that a reader never sees half a
  // file and parallel workers never collide on the same partial path.
  let partial: string;
  for (;;) {
    partial = `${file}.partial.${process.pid}.${partialCounter++}`;
    try {
      writeFileSync(partial, text, { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        continue;
      }
      throw error;
    }
  }
  try {
    renameSync(partial, file);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
}

/**
 * The baseline in the file at `file`. A relative path is relative to the working directory;
 * in a test, give a path from `import.meta.dirname`.
 */
export function baseline(file: string): Baseline {
  return new Baseline(file);
}
