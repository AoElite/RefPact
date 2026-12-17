---
name: archrules
description: archrules architecture tests (Rust crate `archrules`, npm `archrules`). Use when writing or changing architecture rules, or when a test fails with an archrules report.
---

An archrules rule is an architecture decision, written as a test.

## A rule fails

The first line of the report tells the case:

- **`is violated in`**: change the code so that the rule holds. When the task cannot be done
  inside the rule, allow that one use with an exemption (`ignoring_use`, `ignoringImport`)
  from the one module to the one path, and say why in a comment. The patterns, the baseline
  and the severity of the rule stay as they are.
- **`accepts more than the code has`**: a violation is fixed. Run the tests with
  `ARCHRULES_BASELINE=update`. The diff of the baseline file only removes lines or lowers counts.
- **`cannot be checked`**: a pattern matches nothing, usually after a rename. Point it at the
  new path, and keep the rule.

## A new rule

- See it red one time: when the code is clean, add a use that the rule forbids, run the test
  of that rule alone (`cargo test <name>`, `vitest -t "<name>"`, `node --test
  --test-name-pattern "<name>"`), and remove it. A misspelled name of another crate or package
  passes silently. In TypeScript, a misspelled export of a package is `cannot be checked`.
- Rust: `crate::domain` is one module, and `crate::domain::**` is that module and all below it.
- For violations that were there before the rule, check with a baseline
  (`check_with_baseline`, `checkWithBaseline`) and write the file with
  `ARCHRULES_BASELINE=update`. The file goes into version control with the test.

## Look up the API

The guide is in the installed package. Print one section at a time: each is 1 to 6 KB, and a
whole guide is 90 KB.

```sh
awk -v k=vocabulary '/^#+ /{p=tolower($0)~k} p' node_modules/archrules/docs/typescript.md
awk -v k=vocabulary '/^#+ /{p=tolower($0)~k} p' ~/.cargo/registry/src/*/archrules-<version>/docs/rust.md
```

`<version>` is in `Cargo.lock`. `k` is a word of a heading: `vocabulary` lists every rule and
filter, and names the other sections. The TypeScript guide refers to the Rust guide beside it.
Read `limits` only for a rule about code that the source does not show plainly: macros, method
calls and `cfg` in Rust; computed imports, `require`, globals and barrels in TypeScript.

Version 0.7.0 and older have no guide in the package. Theirs is at
`https://raw.githubusercontent.com/AoElite/archrules/v<version>/docs/`.
