// Loading: imports that the compiler does not resolve, and reading tsconfig files.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { scratchDirectory } from "./scratch.ts";

import { all, anyOf, compilerVersion, layers, loadProject, loadProjectFromMemory, loadWorkspace, onionArchitecture, pkg, rule, TAG_TEST, TAG_USE_CLIENT, TAG_USE_SERVER, unverified } from "../src/index.ts";
import { loadHere, parseJsonWithComments } from "../src/frontend/project.ts";
import { loadInNode } from "../src/frontend/node.ts";
import { checks } from "../src/frontend/checks.ts";

// The cross-checks are on in this file: each short way of the front end is compared with the
// long way for every project loaded here, and a difference is an error.
checks.aliases = true;
checks.walk = true;

const dir = scratchDirectory("archrules-loading-");

function write(file: string, text: string): void {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
}

{
  write("tsconfig.json", '{ "compilerOptions": { "module": "preserve", "noEmit": true, "types": [] }, "include": ["src"] }');
  write("src/main.ts", 'import { gone } from "./missing";\nimport { untyped } from "untyped-package";\nimport fs from "node:fs";\nexport const all = [gone, untyped, fs];\n');
  // A package with types inside the root: its files are not files of the project.
  write("node_modules/typed-package/package.json", '{ "name": "typed-package", "types": "index.d.ts" }');
  write("node_modules/typed-package/index.d.ts", "export declare const typed: number;\n");
  write("src/other.ts", 'import { typed } from "typed-package";\nexport const value = typed;\n');
  const project = loadProject(path.join(dir, "tsconfig.json"));

  it("imports that the compiler does not resolve", () => {
    // a package without types is still that package
    {
      const result = rule("r").files(all()).mustNotImport(anyOf(pkg("untyped-package"), pkg("node:fs"))).evaluate(project);
      expect(result).toMatchObject({ ok: true, violations: [{ line: 2 }, { line: 3 }] });
    }

    // a relative import of a file that is not there is reported under its path, with a note
    {
      const result = rule("r").files(all()).mustNotImport(unverified("src/missing")).evaluate(project);
      expect(result).toMatchObject({ ok: true, violations: [{ line: 1, note: "not resolved" }] });
    }

    // a ready-made rule finds it, and not the package without types
    {
      const failure = rule("every import resolves").files(all()).mustNotContain("unresolved-import").verify(project);
      expect(failure?.message).toBe(
        "rule `every import resolves` is violated in 1 place(s):\n  src/main.ts:1:22: [every import resolves] src/main.ts contains unresolved-import (./missing)",
      );
    }
  });
}

it("tsconfig files", () => {
  // are read with comments and trailing commas
  {
    const text = '{\n  // a comment\n  "a": "// not a comment", /* block */\n  "b": [1, 2,],\n}';
    expect(parseJsonWithComments(text, "x.json")).toEqual({ a: "// not a comment", b: [1, 2] });
  }

  // that cannot be read are an error
  {
    expect(() => parseJsonWithComments("{ nope", "x.json")).toThrow(/cannot read x.json/);
  }

  // can be named by their directory
  {
    expect(loadProject(dir).files).toEqual(["src/main.ts", "src/other.ts"]);
  }
});

{
  // Each test script names the compiler it wants. This fails if another one is loaded.
  const wanted: Record<string, string> = { typescript: "7.0.", "typescript-6": "6.0.", "typescript-71": "7.1." };

  it("the compiler", () => {
    // is the version that the test run asked for
    {
      expect(compilerVersion.startsWith(wanted[process.env["ARCHRULES_TYPESCRIPT"] || "typescript"] as string)).toBe(true);
    }
  });
}

// TypeScript 7 removed `baseUrl` and does not resolve with it. TypeScript 6 resolves with it.
{
  const base = scratchDirectory("archrules-baseurl-");
  mkdirSync(path.join(base, "src"), { recursive: true });
  writeFileSync(path.join(base, "tsconfig.json"), '{ "compilerOptions": { "module": "preserve", "noEmit": true, "types": [], "baseUrl": "./src" }, "include": ["src"] }');
  writeFileSync(path.join(base, "src/page.ts"), "export const page = 1;\n");
  writeFileSync(path.join(base, "src/main.ts"), 'import { page } from "page";\nexport const main = page;\n');

  it("baseUrl", () => {
    // is an error with TypeScript 7
    if (!compilerVersion.startsWith("6.")) {
      expect(() => loadProject(base)).toThrow(/sets baseUrl, which TypeScript 7 removed/);
      return;
    }

    // leads to the file with TypeScript 6
    {
      const targets = loadProject(base).facts.facts.map((fact) => (fact.what.type === "reference" ? fact.what.target.join("/") : ""));
      expect(targets).toEqual(["src/page.ts/#page"]);
    }
  });
}

// The first step from an imported name to its export is read from the exports of the module
// and not asked of the compiler for each name. The test setup compares the two for every
// name, so each load here is also that comparison, on modules where it is most likely to fail.
{
  const cjs = scratchDirectory("archrules-cjs-");
  const put = (file: string, text: string): void => {
    mkdirSync(path.dirname(path.join(cjs, file)), { recursive: true });
    writeFileSync(path.join(cjs, file), text);
  };
  put("tsconfig.json", '{ "compilerOptions": { "module": "nodenext", "noEmit": true, "types": [], "allowJs": true, "strict": true }, "include": ["src"] }');
  put("src/space.cts", "namespace box { export const inner = 1; }\nexport = box;\n");
  put("src/object.cts", "const box = { prop: 1 };\nexport = box;\n");
  put("src/class.cts", "class Thing { static made = 1; }\nnamespace Thing { export const extra = 2; export type T = number; }\nexport = Thing;\n");
  put("src/function.cts", "function build() { return 1; }\nbuild.attached = 2;\nexport = build;\n");
  put("src/script.cjs", "module.exports = { made: 1 };\n");
  put("src/both.cts", "export const named = 1;\nconst value = { named: 2 };\nexport default value;\n");
  put("src/esm.mts", "export const plain = 1;\nexport default plain;\n");
  put(
    "src/main.mts",
    [
      'import { inner } from "./space.cjs";',
      'import { prop } from "./object.cjs";',
      'import { extra, made, type T } from "./class.cjs";',
      'import { attached } from "./function.cjs";',
      'import { made as scripted } from "./script.cjs";',
      'import { default as whole, named } from "./both.cjs";',
      'import { default as value, plain } from "./esm.mjs";',
      "export const all: T[] = [inner, prop, extra, made, attached, scripted, whole.default.named, named, value, plain];",
      "",
    ].join("\n"),
  );
  put("src/two.mts", "export const first = 1;\nexport const second = 2;\n");
  put("src/renamed.mts", 'import { first as second } from "./two.mjs";\nexport const all = [second];\n');
  put("src/main.cts", 'import { default as value, named } from "./both.cjs";\nexport const all = [value, named];\n');

  it("names of CommonJS modules", () => {
    const project = loadProject(cjs);
    const targets = (file: string): string[] =>
      project.facts.facts
        .filter((fact) => fact.file === file && fact.what.type === "reference")
        .map((fact) => (fact.what.type === "reference" ? `${fact.line} ${fact.what.target.join("/")}` : ""));

    // with `export =` are the names that the compiler gives
    {
      expect(targets("src/main.mts").slice(0, 7)).toEqual([
        "1 src/space.cts/#inner",
        "2 src/object.cts/#prop",
        "3 src/class.cts/#extra",
        "3 src/class.cts/#made",
        "3 src/class.cts/#T",
        "4 src/function.cts/#attached",
        "5 src/script.cjs/#made",
      ]);
    }

    // a renamed import is the export with the first name
    {
      expect(targets("src/renamed.mts")).toEqual(["1 src/two.mts/#first"]);
    }

    // a default import of a CommonJS module is the answer of the compiler
    {
      expect(targets("src/main.mts").slice(7)).toEqual([
        "6 src/both.cts/#default",
        "6 src/both.cts/#named",
        "7 src/esm.mts/#default",
        "7 src/esm.mts/#plain",
      ]);
      expect(targets("src/main.cts")).toEqual(["1 src/both.cts/#default", "1 src/both.cts/#named"]);
    }
  });
}

// A node whose text has no word that can name a module is not visited. The test setup also
// visits all nodes and compares, so each load here is that comparison, on files where a
// module is named far from the top level or in an unusual way.
{
  const deep = scratchDirectory("archrules-deep-");
  const put = (file: string, text: string): void => {
    mkdirSync(path.dirname(path.join(deep, file)), { recursive: true });
    writeFileSync(path.join(deep, file), text);
  };
  put("tsconfig.json", '{ "compilerOptions": { "module": "nodenext", "noEmit": true, "types": [], "allowJs": true, "checkJs": true, "strict": true }, "include": ["src"] }');
  put("src/lib.ts", "export const a = 1;\nexport type T = number;\nexport const b = 2;\n");
  put(
    "src/inner.ts",
    [
      "// “ünïcödé” 日本語 🎉: the positions count in the text, also after such characters",
      "export function load() {",
      "  if (Math.random() > 2) {",
      '    return import("./lib.ts");',
      "  }",
      '  const inner: import("./lib.ts").T = 1;',
      "  return inner;",
      "}",
      "",
    ].join("\n"),
  );
  put("src/required.cts", 'export function load() {\n  return [1].map(() => require("./lib.ts"));\n}\n');
  put("src/ambient.d.ts", 'declare module "made-up" {\n  export { a } from "./lib.ts";\n}\n');
  put("src/escape.cts", 'export function load() {\n  return r\\u0065quire("./lib.ts");\n}\n');
  put(
    "src/space.ts",
    [
      'import * as lib from "./lib.ts";',
      "// 日本語 🎉",
      "export function load() {",
      "  return [1].map(() => {",
      "    const value: lib.T = lib.a;",
      "    return value + lib",
      "      .b;",
      "  });",
      "}",
      "",
    ].join("\n"),
  );
  put("src/button.tsx", "export function Button(props: { label: number }) {\n  return <button>{props.label}</button>;\n}\n");
  put(
    "src/view.tsx",
    [
      'import { Button } from "./button.tsx";',
      'import * as lib from "./lib.ts";',
      "export function View() {",
      "  return (",
      "    <section>",
      "      <Button label={lib.a} />",
      '      {[1].map(() => import("./lib.ts"))}',
      "    </section>",
      "  );",
      "}",
      "",
    ].join("\n"),
  );
  put("src/doc.js", '/** @typedef {import("./lib.ts").T} Alias */\nconst first = 1;\n/** @type {import("./lib.ts").T} */\nconst second = 2;\nexport { first, second };\n');

  const project = loadProject(deep);
  const targets = (file: string): string[] =>
    project.facts.facts
      .filter((fact) => fact.file === file)
      .map((fact) => (fact.what.type === "reference" ? `${fact.line}:${fact.column} ${fact.what.target.join("/")}` : ""));






  // The native compiler makes nodes from the types in JSDoc comments.

  it("modules that are named below the top level", () => {
    // in a function: a dynamic import and an import type
    {
      expect(targets("src/inner.ts")).toEqual(["4:12 src/lib.ts", "6:35 src/lib.ts/#T"]);
    }

    // in a function: a require call
    {
      expect(targets("src/required.cts")).toEqual(["2:24 src/lib.ts"]);
    }

    // in a declared module: a re-export
    {
      expect(targets("src/ambient.d.ts")).toEqual(["2:12 src/lib.ts/#a"]);
    }

    // with an escape in the name `require`
    {
      expect(targets("src/escape.cts")).toEqual(["2:10 src/lib.ts"]);
    }

    // as members of a namespace import
    {
      expect(targets("src/space.ts")).toEqual(["1:13 src/lib.ts", "5:22 src/lib.ts/#T", "5:30 src/lib.ts/#a", "7:8 src/lib.ts/#b"]);
    }

    // in the JSX of a React component
    {
      expect(targets("src/view.tsx")).toEqual(["1:10 src/button.tsx/#Button", "2:13 src/lib.ts", "6:26 src/lib.ts/#a", "7:22 src/lib.ts"]);
    }

    // in the JSDoc comments of a JavaScript file
    {
      expect(targets("src/doc.js")).toEqual(["1:34 src/lib.ts/#T", "3:31 src/lib.ts/#T"]);
    }
  });
}

it("loadProjectFromMemory, loadWorkspace, and testFiles with exceptInTestCode", () => {
  // In-memory project with testFiles enabled tags test facts and declarations with TAG_TEST.
  const mem = loadProjectFromMemory(
    {
      "src/domain/order.ts": "export const order = 1;\n",
      "src/db/store.ts": "export const store = 1;\n",
      "src/domain/order.test.ts": 'import { store } from "../db/store";\nexport const t = store;\n',
    },
    { testFiles: true },
  );
  expect(mem.facts.tags).toEqual([TAG_TEST]);
  const noDb = rule("domain does not import db").files(anyOf("src/domain/**")).mustNotImport(anyOf("src/db/**"));
  expect(noDb.verify(mem)?.type).toBe("violated");
  noDb.exceptInTestCode().check(mem);
  layers("app").layer("db", "src/db/**").layer("domain", "src/domain/**").exceptInTestCode().check(mem);
  onionArchitecture("onion").domainModels("src/domain/**").adapter("db", "src/db/**").exceptInTestCode().check(mem);

  // Mid-path `**` in `testFiles` matches zero and multiple directory segments without dropping `/`.
  const midGlob = loadProjectFromMemory(
    {
      "src/db/store.ts": "export const store = 1;\n",
      "src/test.ts": 'import { store } from "./db/store";\nexport const a = store;\n',
      "src/a/b/test.ts": 'import { store } from "../../db/store";\nexport const b = store;\n',
      "srctest.ts": 'import { store } from "./src/db/store";\nexport const c = store;\n',
    },
    { testFiles: ["src/**/test.ts"] },
  );
  rule("src does not import db").files(anyOf("src/**")).mustNotImport(anyOf("src/db/**")).exceptInTestCode().check(midGlob);
  expect(
    rule("root does not import db").files(anyOf("srctest.ts")).mustNotImport(anyOf("src/db/**")).exceptInTestCode().verify(midGlob)?.type,
  ).toBe("violated");

  // Without `testFiles`, `exceptInTestCode()` is an invalid-rule error (unknown tag).
  const untagged = loadProjectFromMemory({
    "src/a.ts": 'import { b } from "./b";\nexport const a = b;\n',
    "src/b.ts": "export const b = 1;\n",
  });
  const unknownTag = rule("no b").files(anyOf("src/a.ts")).mustNotImport(anyOf("src/b.ts")).exceptInTestCode().verify(untagged);
  expect(unknownTag?.type === "invalid" && unknownTag.errors[0]?.code).toBe("unknown-tag");

  // `loadWorkspace` discovers member projects from `pnpm-workspace.yaml` and `package.json` `workspaces`.
  for (const kind of ["pnpm", "npm"] as const) {
    const ws = scratchDirectory(`archrules-ws-${kind}-`);
    const put = (file: string, text: string): void => {
      mkdirSync(path.dirname(path.join(ws, file)), { recursive: true });
      writeFileSync(path.join(ws, file), text);
    };
    if (kind === "pnpm") {
      put("pnpm-workspace.yaml", 'packages:\n  - "packages/*"\n  - "!packages/ignored"\n');
    } else {
      put("package.json", JSON.stringify({ name: "root", workspaces: ["packages/*", "!packages/ignored"] }));
    }
    const tsConfig = '{ "compilerOptions": { "module": "preserve", "noEmit": true, "types": [] }, "include": ["src"] }';
    put("packages/core/tsconfig.json", tsConfig);
    put("packages/core/src/index.ts", "export const core = 1;\n");
    put("packages/web/tsconfig.json", tsConfig);
    put("packages/web/src/index.ts", 'import { core } from "../../core/src/index";\nexport const web = core;\n');
    put("packages/ignored/tsconfig.json", tsConfig);
    put("packages/ignored/src/index.ts", "export const ignored = 1;\n");

    const loaded = loadWorkspace(ws);
    expect(loaded.files).toEqual(["packages/core/src/index.ts", "packages/web/src/index.ts"]);
    rule("core does not import web").files(anyOf("packages/core/**")).mustNotImport(anyOf("packages/web/**")).check(loaded);
  }
});

it("cache: the facts of a load are kept, and made again when what the load read changes", () => {
  // The project is one directory of a larger one, as a package of a monorepo is.
  const root = path.join(scratchDirectory("archrules-cache-"), "app");
  const put = (file: string, text: string): void => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  put("tsconfig.json", JSON.stringify({ extends: ["./base.json", "cfg-pkg"], include: ["src"] }));
  put("base.json", JSON.stringify({ compilerOptions: { module: "preserve", noEmit: true, types: [] } }));
  put("node_modules/cfg-pkg/package.json", JSON.stringify({ name: "cfg-pkg", version: "1.0.0", tsconfig: "./preset.json" }));
  put("node_modules/cfg-pkg/preset.json", JSON.stringify({ compilerOptions: { allowJs: false } }));
  put("src/a.ts", 'import { b } from "./b";\nimport { thing } from "pkg";\nimport { raw } from "bare";\nexport const a = [b, thing, raw];\n');
  put("src/b.ts", "export const b = 1;\n");
  put("src/extra.js", "export const extra = 1;\n");
  put("node_modules/pkg/package.json", JSON.stringify({ name: "pkg", version: "1.0.0", types: "index.d.ts" }));
  put("node_modules/pkg/index.d.ts", "export declare const thing: number;\n");
  put("node_modules/pkg/alt.d.ts", "export declare const thing: string;\n");
  put("node_modules/bare/index.d.ts", "export declare const raw: number;\n");
  put("node_modules/bare/alt.d.ts", "export declare const raw: number;\nexport declare const alt: string;\n");
  put(".git/HEAD", "ref: refs/heads/main\n");
  // The directory of the kept facts is below the root: what it holds does not count.
  const cache = path.join(root, "kept");
  const load = (options: Parameters<typeof loadProject>[1] = {}): ReturnType<typeof loadProject> => loadProject(root, { cache, ...options });
  // A kept project is told from a loaded one by a mark that the test writes into each file.
  const mark = (directory = cache): void => {
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name);
      const [header, value] = readFileSync(file, "utf8").split("\n") as [string, string];
      writeFileSync(file, `${header}\n${JSON.stringify({ ...(JSON.parse(value) as object), clientFiles: ["kept"] })}`);
    }
  };
  const isKept = (options?: Parameters<typeof loadProject>[1]): boolean => load(options).clientFiles.includes("kept");
  /** The change makes the facts again, and they are then kept until the next change. */
  const madeAgainBy = (change: () => void): ReturnType<typeof loadProject> => {
    change();
    const loaded = load();
    expect(loaded.clientFiles).toEqual([]);
    mark();
    expect(isKept()).toBe(true);
    return loaded;
  };

  const first = madeAgainBy(() => {});
  expect(readdirSync(cache)).toHaveLength(1);
  // The kept facts are those of the load: a rule gives the same report.
  const noB = rule("a does not import b").files(anyOf("src/a.ts")).mustNotImport(anyOf("src/b.ts"));
  expect(noB.verify(load())?.message).toBe(noB.verify(first)?.message);
  expect(noB.verify(first)?.type).toBe("violated");

  // The text of a file of the program, and a file that is added.
  expect(noB.verify(madeAgainBy(() => put("src/a.ts", 'import { thing } from "pkg";\nimport { raw } from "bare";\nexport const a = [thing, raw];\n')))).toBeUndefined();
  expect(madeAgainBy(() => put("src/new.ts", "export const fresh = 1;\n")).files).toContain("src/new.ts");
  // A file that the load does not read counts by its name, not by its text, and what is
  // in `.git` does not count.
  madeAgainBy(() => put("notes.txt", "one"));
  put("notes.txt", "two");
  put(".git/index", "x");
  expect(isKept()).toBe(true);
  // A tsconfig file that another extends (relative or via a package's `tsconfig` field), the
  // declaration file of a package, a package manifest that switches between existing
  // declaration files (or is newly added to a package), a package that is added, and a lockfile.
  madeAgainBy(() => put("base.json", JSON.stringify({ compilerOptions: { module: "preserve", noEmit: true, types: [], strict: true } })));
  expect(madeAgainBy(() => put("node_modules/cfg-pkg/preset.json", JSON.stringify({ compilerOptions: { allowJs: true } }))).files).toContain("src/extra.js");
  madeAgainBy(() => put("node_modules/pkg/index.d.ts", "export declare const thing: string;\n"));
  madeAgainBy(() => put("node_modules/pkg/package.json", JSON.stringify({ name: "pkg", version: "1.0.0", types: "alt.d.ts" })));
  const withBareManifest = madeAgainBy(() => put("node_modules/bare/package.json", JSON.stringify({ name: "bare", version: "1.0.0", types: "alt.d.ts" })));
  expect(rule("bare alt").files(all()).mustNotImport(anyOf(pkg("bare").export("alt"))).verify(withBareManifest)).toBeUndefined();
  madeAgainBy(() => put("node_modules/added/package.json", JSON.stringify({ name: "added", version: "1.0.0" })));
  madeAgainBy(() => put("node_modules/@scope/one/package.json", JSON.stringify({ name: "@scope/one", version: "1.0.0" })));
  madeAgainBy(() => put("node_modules/@scope/two/package.json", JSON.stringify({ name: "@scope/two", version: "1.0.0" })));
  madeAgainBy(() => put("package-lock.json", "{}"));
  madeAgainBy(() => put("package-lock.json", '{ "lockfileVersion": 3 }'));
  // A package and a lockfile of the directory above, where an import also finds packages.
  madeAgainBy(() => put("../node_modules/hoisted/package.json", JSON.stringify({ name: "hoisted", version: "1.0.0" })));
  madeAgainBy(() => put("../node_modules/hoisted-too/package.json", JSON.stringify({ name: "hoisted-too", version: "1.0.0" })));
  madeAgainBy(() => put("../pnpm-lock.yaml", "lockfileVersion: 9\n"));
  // Other options are another load, with its own file.
  expect(isKept({ resolveUses: true })).toBe(false);
  expect(readdirSync(cache)).toHaveLength(2);
  expect(isKept()).toBe(true);
  // A project from memory is in a new directory each time, so nothing of it is kept.
  loadProjectFromMemory({ "src/a.ts": "export const a = 1;\n" }, { cache });
  expect(readdirSync(cache)).toHaveLength(2);

  // `true` keeps the facts in `node_modules/.cache/archrules` of the root.
  const standard = path.join(root, "node_modules", ".cache", "archrules");
  expect(existsSync(standard)).toBe(false);
  expect(loadProject(root, { cache: true }).files).toEqual(["src/a.ts", "src/b.ts", "src/extra.js", "src/new.ts"]);
  mark(standard);
  expect(loadProject(root, { cache: true }).clientFiles).toEqual(["kept"]);

  // A load in a process of Node, which a runtime without the handle of the compiler uses,
  // gives the same project and the same error.
  expect(loadInNode({ inputs: [root], options: {} })).toEqual(JSON.parse(JSON.stringify(loadHere([root], {}))));
  expect(() => loadInNode({ inputs: [path.join(root, "nothing")], options: {} })).toThrow(`${path.join(root, "nothing")} does not exist`);
  expect(() => loadInNode({ inputs: [root], options: {} }, "archrules-no-such-node")).toThrow("TypeScript 7 gives its compiler to Node only");
});

it("styles: true tracks CSS/SCSS/module boundaries and stylesheet imports", () => {
  const files: Record<string, string> = {
    "tsconfig.json": JSON.stringify({
      compilerOptions: { module: "preserve", noEmit: true, types: [], paths: { "@/*": ["./src/*"] } },
      include: ["src"],
    }),
    "src/env.d.ts": 'declare module "*.module.css" {\n  const classes: Record<string, string>;\n  export default classes;\n}\n',
    "src/styles/tokens.css": ":root { --accent: blue; }\n",
    "src/styles/_mixins.scss": '@use "sass:math";\n.box { padding: 4px; }\n',
    "src/styles/global.scss": [
      '/* @import "./ignored.css"; */',
      '// @use "./also-ignored";',
      '@import url("./tokens.css");',
      '@use "mixins";',
      '@forward "./tokens";',
      '@import "tailwindcss";',
      '.fake { content: "@import \'./nope.css\'"; }',
      '@import "./missing.css";',
      "",
    ].join("\n"),
    "src/features/checkout/Checkout.module.css": ".root { color: var(--accent); }\n",
    "src/features/checkout/index.ts": 'import styles from "./Checkout.module.css";\nexport const Checkout = styles["root"];\n',
    "src/features/cart/index.ts": [
      'import "@/styles/tokens.css";',
      'import "../checkout/Checkout.module.css?inline";',
      "export const Cart = 1;",
      "",
    ].join("\n"),
  };

  // Default load leaves stylesheets out of project.files.
  const plain = loadProjectFromMemory(files);
  expect(plain.files.some((file) => file.endsWith(".css") || file.endsWith(".scss"))).toBe(false);

  const styled = loadProjectFromMemory(files, { styles: true });
  expect(styled.files).toContain("src/styles/tokens.css");
  expect(styled.files).toContain("src/styles/_mixins.scss");
  expect(styled.files).toContain("src/styles/global.scss");
  expect(styled.files).toContain("src/features/checkout/Checkout.module.css");

  const refs = (file: string): string[] =>
    styled.facts.facts
      .filter((fact) => fact.file === file && fact.what.type === "reference")
      .map((fact) => (fact.what.type === "reference" ? `${fact.line}:${fact.column} ${fact.what.target.join("/")}${fact.note ? ` (${fact.note})` : ""}` : ""));

  // Ambient `declare module "*.module.css"` does not hijack the CSS module target to `src/env.d.ts`.
  expect(refs("src/features/checkout/index.ts")).toEqual(["1:8 src/features/checkout/Checkout.module.css/#default"]);
  // `paths` aliases (`@/styles/tokens.css`) and query suffixes (`?inline`) resolve to the stylesheet unit.
  expect(refs("src/features/cart/index.ts")).toEqual([
    "1:1 src/styles/tokens.css",
    "2:1 src/features/checkout/Checkout.module.css",
  ]);
  // `@import url(..)`, `@use` Sass partial, `@forward`, npm package, and unresolved relative CSS import.
  expect(refs("src/styles/global.scss")).toEqual([
    "3:1 src/styles/tokens.css",
    "4:1 src/styles/_mixins.scss",
    "5:1 src/styles/tokens.css",
    "6:1 npm:tailwindcss",
    "8:1 src/styles/missing.css (not resolved)",
  ]);

  // Slice encapsulation catches cross-feature CSS module imports.
  const encapsulated = rule("features are entered through their index")
    .files(anyOf("src/features/**"))
    .mustOnlyBeEnteredThrough(anyOf("src/features/*"), anyOf("src/features/*/index.ts"))
    .verify(styled);
  expect(encapsulated?.type).toBe("violated");
  expect(encapsulated?.message).toContain("src/features/cart/index.ts");
  expect(encapsulated?.message).toContain("src/features/checkout/Checkout.module.css");

  // Package rules see stylesheet `@import` of npm packages.
  const noTailwind = rule("stylesheets do not import tailwindcss")
    .files(anyOf("src/styles/**"))
    .mustNotImport(anyOf(pkg("tailwindcss")))
    .verify(styled);
  expect(noTailwind?.type).toBe("violated");
  expect(noTailwind?.message).toContain("src/styles/global.scss:6:1");
});

it('directives: true tags "use client" and "use server" files for RSC boundaries', () => {
  const files: Record<string, string> = {
    "src/db/client.ts": 'export const query = () => "rows";\n',
    "src/actions/order.ts": [
      "// Server action module",
      '"use strict";',
      '"use server";',
      'import { query } from "../db/client";',
      "export const submitOrder = () => query();",
      "",
    ].join("\n"),
    "src/ui/CheckoutButton.tsx": [
      "/* client boundary */",
      "'use client'",
      'import { submitOrder } from "../actions/order";',
      "export const CheckoutButton = () => submitOrder();",
      "",
    ].join("\n"),
    "src/ui/LeakyWidget.tsx": [
      '"use client";',
      'import { helper } from "../shared/helper";',
      "export const LeakyWidget = () => helper();",
      "",
    ].join("\n"),
    "src/shared/helper.ts": [
      'const notADirective = "use client";',
      'import { query } from "../db/client";',
      "export const helper = () => notADirective + query();",
      "",
    ].join("\n"),
    "src/ui/NotDirective.ts": ['"use client" + " expression";', "export const value = 1;", ""].join("\n"),
    "src/ui/MultilineExpr.ts": ['"use client"', ".toUpperCase();", "export const upper = 1;", ""].join("\n"),
  };

  // Default load leaves directive lists empty and rejects `exceptInClientCode` / `exceptInServerCode`.
  const plain = loadProjectFromMemory(files);
  expect(plain.clientFiles).toEqual([]);
  expect(plain.serverFiles).toEqual([]);
  const badClient = rule("no db").files(anyOf("src/ui/**")).mustNotImport(anyOf("src/db/**")).exceptInClientCode().verify(plain);
  expect(badClient?.type === "invalid" && badClient.errors[0]?.code).toBe("unknown-tag");
  const badServer = rule("no db").files(anyOf("src/ui/**")).mustNotImport(anyOf("src/db/**")).exceptInServerCode().verify(plain);
  expect(badServer?.type === "invalid" && badServer.errors[0]?.code).toBe("unknown-tag");

  const app = loadProjectFromMemory(files, { directives: true, testFiles: true });
  expect(app.facts.tags).toEqual([TAG_TEST, TAG_USE_CLIENT, TAG_USE_SERVER]);
  expect(app.clientFiles).toEqual(["src/ui/CheckoutButton.tsx", "src/ui/LeakyWidget.tsx"]);
  expect(app.serverFiles).toEqual(["src/actions/order.ts"]);

  // Client components may call `"use server"` actions across the RPC boundary,
  // but must not reach `src/db/**` through shared non-server modules.
  const rscCheck = rule("client modules do not reach the database")
    .files(anyOf(...app.clientFiles))
    .mustNotReach(anyOf("src/db/**"))
    .exceptInServerCode()
    .evaluate(app);
  expect(rscCheck.ok).toBe(true);
  if (rscCheck.ok) {
    expect(rscCheck.violations.map((v) => v.file)).toEqual(["src/ui/LeakyWidget.tsx"]);
  }

  // `exceptInClientCode()` leaves out facts from `"use client"` files.
  rule("non-client ui does not import actions")
    .files(anyOf("src/ui/**"))
    .mustNotImport(anyOf("src/actions/**"))
    .exceptInClientCode()
    .check(app);
  layers("rsc layers")
    .layer("ui", "src/ui/**")
    .layer("actions", "src/actions/**")
    .layer("shared", "src/shared/**")
    .layer("db", "src/db/**")
    .exceptInClientCode()
    .exceptInServerCode()
    .check(app);
});
