/**
 * What exists outside the project, as far as the front end knows all of it: the modules of
 * Node by name, and the exports of each package that the compiler lists. The core then
 * reports a target that names a module of Node or an export of such a package that does not
 * exist (SPEC section 5.1), as it does for a file of the project.
 */
import { builtinModules, isBuiltin } from "node:module";

import type { Fact, Path, RawPattern } from "../core/index.ts";
import type { CompilerProject, TsSymbol } from "./compiler.ts";
import { exportSegment, nodeSegment } from "./paths.ts";

const NODE = nodeSegment("");
const PACKAGE_PREFIXES: readonly string[] = [NODE, "npm:"];
const EXPORT = exportSegment("");

/** Prefix-only built-ins that older Node 22 releases omit from `builtinModules`. */
const PREFIX_ONLY_BUILTINS: readonly string[] = ["node:ffi", "node:sea", "node:sqlite", "node:test", "node:test/reporters"];

/** The modules of Node as paths: `fs/promises` is `["node:fs", "promises"]`. */
const NODE_MODULES: readonly Path[] = [
  ...new Set([...builtinModules, ...PREFIX_ONLY_BUILTINS.filter((name) => isBuiltin(name))]),
].map((name) => {
  const [module, ...subpath] = name.replace(/^node:/, "").split("/") as [string, ...string[]];
  return [nodeSegment(module), ...subpath];
});

interface Listed {
  readonly base: Path;
  /** The names of the exports. `undefined` when the compiler does not list all of them. */
  names: Set<string> | undefined;
}

interface SeenSymbol {
  /** The export names of this compiler symbol, or `undefined` when the compiler does not list all of them. */
  readonly names: readonly string[] | undefined;
  /** The `base` ids that have already received `names`. */
  readonly bases: Set<string>;
}

export class OutsideModules {
  private readonly modules = new Map<string, Listed>();
  private readonly seen = new Map<CompilerProject, Map<unknown, SeenSymbol>>();

  /**
   * Reads what the module at `base` exports, when it is a package or a module of Node. One
   * path can be several modules, for example the types for `import` and those for `require`:
   * the names of all of them count.
   */
  see(base: Path, module: TsSymbol, project: CompilerProject): void {
    // The name of a module has quotes. The symbol of another thing has no list of exports.
    if (!PACKAGE_PREFIXES.some((prefix) => base[0]?.startsWith(prefix)) || !module.name.startsWith('"')) {
      return;
    }
    let seen = this.seen.get(project);
    if (seen === undefined) {
      seen = new Map();
      this.seen.set(project, seen);
    }
    const key = project.symbolKey(module);
    let cached = seen.get(key);
    if (cached === undefined) {
      // A module without exports can be `declare module "m";`, which has every name. With
      // `export =`, an import can name a property of the value. The load has asked for the
      // exports of most modules before, so the second question is the one that costs.
      const found = project.exportsOf(module);
      const names = found.size === 0 || project.hasExportAssignment(module) ? undefined : [...found.keys()];
      cached = { names, bases: new Set() };
      seen.set(key, cached);
    }
    const id = base.join("\0");
    if (cached.bases.has(id)) {
      return;
    }
    cached.bases.add(id);
    let listed = this.modules.get(id);
    if (listed === undefined) {
      listed = { base, names: new Set() };
      this.modules.set(id, listed);
    }
    if (listed.names === undefined) {
      return;
    }
    if (cached.names === undefined) {
      listed.names = undefined;
      return;
    }
    for (const name of cached.names) {
      listed.names.add(name);
    }
  }

  /**
   * The patterns for `closed` of the fact set, and the paths that they cover for `items`. A
   * name that a reference of the project has is listed too, so that a rule about a name that
   * the code uses is never an error: JavaScript can import a name that the types do not have.
   */
  listed(facts: readonly Fact[]): { readonly items: Path[]; readonly closed: RawPattern[] } {
    const items = new Map<string, Path>(NODE_MODULES.map((module) => [module.join("\0"), module]));
    const closed: RawPattern[] = [[`${NODE}*`, "**"]];
    const add = (path: Path): void => {
      items.set(path.join("\0"), path);
    };
    for (const { base, names } of this.modules.values()) {
      if (names !== undefined) {
        closed.push([...base, `${EXPORT}*`]);
        for (const name of names) {
          add([...base, exportSegment(name)]);
        }
      }
    }
    for (const fact of facts) {
      if (fact.what.type !== "reference") {
        continue;
      }
      for (const path of [fact.what.target, ...(fact.what.aliases ?? [])]) {
        const head = path[0];
        if (head === undefined || !PACKAGE_PREFIXES.some((prefix) => head.startsWith(prefix))) {
          continue;
        }
        const name = path.findIndex((segment, index) => index > 0 && segment.startsWith(EXPORT));
        if (head.startsWith(NODE)) {
          add(name === -1 ? path : path.slice(0, name));
        }
        if (name !== -1 && this.modules.get(path.slice(0, name).join("\0"))?.names !== undefined) {
          add(path.slice(0, name + 1));
        }
      }
    }
    const sorted = [...items.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return { items: sorted.map(([, path]) => path), closed };
  }
}
