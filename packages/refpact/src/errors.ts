/** Failures and the error that `check` throws. */
import type { RuleError, StaleEntry, Violation } from "./core/index.ts";

/**
 * Why a rule did not pass.
 *
 * - `violated`: the code breaks the rule.
 * - `invalid`: the rule cannot fail as written, for example because a pattern matches nothing.
 * - `stale-baseline`: the baseline accepts violations that the code no longer has.
 * - `baseline`: the baseline file cannot be read or written.
 * - `stale-diagram`: the diagram file does not hold the diagram of the rule.
 * - `diagram`: the diagram file cannot be read or written, or its name gives no format.
 * - `malformed`: a rule or a group of rules cannot fail as written, for example layers with one layer only.
 * - `several`: several rules of one group did not pass.
 */
export type Failure =
  | {
      readonly type: "violated";
      /** The name of the rule. */
      readonly rule: string;
      /** Why the rule exists, when it says so. See {@link ImportRule.because}. */
      readonly reason?: string;
      /** The violations that no baseline accepts. */
      readonly violations: readonly Violation[];
      /** The report. */
      readonly message: string;
    }
  | {
      readonly type: "invalid";
      /** The name of the rule. */
      readonly rule: string;
      /** Every reason, in the order of the specification. */
      readonly errors: readonly RuleError[];
      /** The report. */
      readonly message: string;
    }
  | {
      readonly type: "stale-baseline";
      /** The name of the rule. */
      readonly rule: string;
      /** The baseline file. */
      readonly file: string;
      /** The entries that accept too much. */
      readonly entries: readonly StaleEntry[];
      /** The report. */
      readonly message: string;
    }
  | {
      readonly type: "baseline";
      /** What went wrong. */
      readonly message: string;
    }
  | {
      readonly type: "stale-diagram";
      /** The name of the rule. */
      readonly rule: string;
      /** The diagram file. */
      readonly file: string;
      /** The report. */
      readonly message: string;
    }
  | {
      readonly type: "diagram";
      /** What went wrong. */
      readonly message: string;
    }
  | {
      readonly type: "malformed";
      /** The name of the rule or of the group. */
      readonly rule: string;
      /** What is wrong with it. */
      readonly message: string;
    }
  | {
      readonly type: "several";
      /** The failures of the rules, in the order of the rules. */
      readonly failures: readonly Failure[];
      /** The reports of all failures. */
      readonly message: string;
    };

/** The error that `check` throws. Its message is the report. */
export class ArchitectureError extends Error {
  /** Why the rule did not pass. */
  declare readonly failure: Failure;

  constructor(failure: Failure) {
    super(failure.message);
    this.name = "ArchitectureError";
    // Not enumerable: a test runner that prints the properties of an error, as that of Node
    // does, would print the report a second time, and the violations as `[Object]`.
    Object.defineProperty(this, "failure", { value: failure, enumerable: false });
  }
}

/** What `make` gives, or the failure of the {@link ArchitectureError} that it throws. @internal */
export function orFailure<T>(make: () => T): T | Failure {
  try {
    return make();
  } catch (error) {
    if (error instanceof ArchitectureError) {
      return error.failure;
    }
    throw error;
  }
}

/** Throws an {@link ArchitectureError} when a rule failed. @internal */
export function passes(failure: Failure | undefined): void {
  if (failure !== undefined) {
    throw new ArchitectureError(failure);
  }
}
