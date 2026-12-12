// The same rules under the test runner of Bun: `bun test architecture.bun.test.ts`.
import { test } from "bun:test";

import { app, rules } from "./architecture.rules.ts";

for (const rule of rules) {
  test(rule.toCore().name, () => rule.check(app));
}
