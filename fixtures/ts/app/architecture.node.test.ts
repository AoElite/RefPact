// The same rules under the test runner of Node: `node --test architecture.node.test.ts`.
import assert from "node:assert/strict";
import * as legacy from "@aoelite/refpact-ts";
import * as current from "archrules";
import { test } from "node:test";

import { app, rules } from "./architecture.rules.ts";

for (const rule of rules) {
  test(rule.toCore().name, () => rule.check(app));
}

test("the previous package re-exports the same API", () => {
  assert.deepEqual({ ...legacy }, { ...current });
});
