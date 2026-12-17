# Moving from RefPact to archrules

Version 0.10 introduces the name `archrules`. Existing 0.9 installations keep working.
A dependency range such as `^0.9.0` stays on 0.9. Upgrade explicitly when you are ready.

| Current dependency | New dependency | Import change |
| --- | --- | --- |
| Rust `refpact` | `archrules = "0.10"` | `refpact::` → `archrules::` |
| Rust `refpact-core` | `archrules-core = "0.10"` | `refpact_core::` → `archrules_core::` |
| npm `@aoelite/refpact-ts` | `"archrules": "^0.10.0"` | `from "@aoelite/refpact-ts"` → `from "archrules"` |

Keep each dependency in its current section, refresh the lockfile, and run your tests.
The rule API stays the same. For a gradual migration, once the 0.10 compatibility
packages are published, upgrade the old names to 0.10 first. They re-export archrules.
Use matching versions of both names while migrating so they share types and runtime values.

## CI and saved files

- Replace `REFPACT_BASELINE` with `ARCHRULES_BASELINE` and `REFPACT_DIAGRAM` with
  `ARCHRULES_DIAGRAM`. Both languages accept the old names until 1.0. A new variable takes
  precedence even when empty. Only the exact value `update` enables writing.
- Keep your baseline and diagram files. The old baseline header is a comment. An update
  will write the new header. Run tests without update variables first so you can review
  any differences before accepting them.
- Check rules that explicitly match a renamed dependency, scripts that parse diagnostic
  text, and snapshots that include the old name. Default analysis caches rebuild under
  the new name.

The plan is to retire legacy environment variables and stop releasing compatibility
packages at 1.0. Existing releases will remain available.
