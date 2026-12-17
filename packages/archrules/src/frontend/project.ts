/** Loads TypeScript projects through the compiler and turns their imports into facts. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Declaration, Fact, FactSet, Path, Relation } from "../core/index.ts";
import { checks } from "./checks.ts";
import { COMPONENT_EXTENSIONS, componentFiles, componentOf } from "./components.ts";
import type { ComponentExtension } from "./components.ts";
import { kept } from "./cache.ts";
import { compilerVersion, nativeCompiler, openProjects, SyntaxKind } from "./compiler.ts";
import type { CompilerProject, Node, SourceFile, TsSymbol } from "./compiler.ts";
import { DEPENDENCY_KINDS, dependencyFacts, PACKAGE_ITEM_KIND, PACKAGE_PROPERTIES } from "./dependencies.ts";
import { existsSync, noting, readdirSync, readFileSync, statSync } from "./disk.ts";
import { collectDeclarations, ITEM_KINDS, MEMBER_KINDS, MODIFIERS, RELATIONS, VISIBILITIES } from "./declarations.ts";
import { loadInNode } from "./node.ts";
import { collectAccesses, collectGlobalUses, collectMarkers, collectMemberUses, collectModuleUses, collectNameSites, GLOBAL_KIND, KINDS, MARKERS, MEMBER_KIND } from "./imports.ts";
import type { Kind, ModuleUse } from "./imports.ts";
import { ATTACHED_PREFIXES, exportSegment, globalSegment, HIDDEN_PREFIXES, nodeSegment, packageSegment } from "./paths.ts";
import { OutsideModules } from "./outside.ts";
import { isStyleFile, parseComponentStyles, parseStyleImports, STYLE_EXTENSIONS } from "./styles.ts";
import type { StyleImport } from "./styles.ts";

/** Options of {@link loadProject}. */
export interface LoadOptions {
  /**
   * The directory that file paths in rules are relative to. Files outside it are not units.
   * Default: the directory of the first tsconfig file.
   */
  readonly root?: string;
  /**
   * Resolves what `object.name` names when the object is a value: a member of a class, of an
   * interface or of an enum of the project. Each such use in another file is a reference of
   * the kind `member` to `file.ts#Owner#name`, so that `order.total()` is a use of
   * `src/domain/order.ts#Order#total`.
   *
   * The load then reads every function body and asks the compiler about each access, which
   * takes longer. Default: `false`.
   */
  readonly resolveMembers?: boolean;
  /**
   * Lets each use of an imported name count as an import, inside the item that holds it.
   * After `import { query } from "./db"`, each `query(..)` is a reference to
   * `src/db.ts#query`, of the kind of its import, and every reference says which item of
   * the file it is in. A rule about what the code of an item imports needs this:
   * `items(..).mustNotImport(..)` and `mustOnlyImport(..)`.
   *
   * A rule about files then reports the import and each use of its name, as a rule about
   * modules does in Rust. The load reads every function body and asks the compiler about
   * each place, which takes longer. Default: `false`.
   */
  readonly resolveUses?: boolean;
  /**
   * Lets a use of a member of an interface or of a class also count as a use of the same
   * member of each class of the project that implements or extends it. `store.save(order)`,
   * where `store` is a `Store`, is then also a **candidate** use of `PgStore#save`, because
   * the call can run it. A rule about what the code can reach, such as `mustNotReach`, then
   * follows the call into the classes.
   *
   * This turns on {@link LoadOptions.resolveMembers}. It is not the default, because it
   * turns around what an interface is for: with it, the code that calls the interface uses
   * the files that implement it. A rule leaves the candidates out with
   * `ignoringCandidates()`. Default: `false`.
   */
  readonly followImplementations?: boolean;
  /**
   * Reads the code of component files: `.svelte`, `.vue` and `.astro`. `true` reads all
   * three, and a list names the extensions to read.
   *
   * Each component file is a file of the project under its own name, `src/App.svelte`. Its
   * code is what its `<script>` blocks hold, and for Astro also the part between the `---`
   * lines at its start. The imports and the globals of that code are references as in a
   * TypeScript file, at their lines and columns in the component, and an import of
   * `./App.svelte` leads to the component.
   *
   * The markup is not read: a global or a member that only the markup uses is not seen. A
   * component that the markup uses is imported in the script, so no import is missed.
   *
   * The compiler then asks archrules for each file that it reads, which makes the load
   * slower. Default: `false`.
   */
  readonly components?: boolean | readonly ComponentExtension[];
  /**
   * Reads the dependencies that the `package.json` files name, and the packages that those
   * need.
   *
   * The code shows which packages a file imports. A `package.json` shows which packages are
   * installed, also those that no code imports. With this option, each `package.json` that a
   * file of the project belongs to is a file of the project under its path, `package.json`
   * or `packages/app/package.json`, and each dependency is a reference from it to the
   * package, at the line of its key:
   *
   * - `dependency`, `dev-dependency`, `peer-dependency` and `optional-dependency` for what
   *   the file names. A package that another `package.json` of the project declares is also
   *   a reference to that file, so the rules about files, such as `mustBeAcyclic`, see the
   *   dependencies between the packages of a monorepo.
   * - `transitive-dependency` for each other package that a dependency needs, with the
   *   packages on the way in the note of the violation, and `transitive-dev-dependency`
   *   when only the `devDependencies` need it. They are found in the `node_modules`
   *   directories, as Node finds them; a package that is not installed is not followed.
   *
   * A `package.json` with a name declares one item of the kind `package`.
   *
   * ```ts
   * const app = loadProject("tsconfig.json", { readDependencies: true });
   * rule("the app is installed without lodash")
   *   .files(anyOf("package.json"))
   *   .mustNotImport(anyOf(pkg("lodash")))
   *   .onlyKinds("dependency", "transitive-dependency")
   *   .check(app);
   * ```
   *
   * `mustOnlyImportDeclaredPackages` and `mustNotImportDevDependencies` need this option.
   *
   * Each of these references has the version and the licence of the installed package as
   * `properties`, for a check of your own: `seen.reference.properties?.["license"]`. Name
   * them in the rule, with `readingProperties`.
   *
   * It is not the default: a `package.json` is then a file that `all()` selects, so a rule
   * with a list of what the files may import would have to name every package, and a rule
   * such as `mustBeImported` would have to leave the file out. The load reads the
   * `package.json` of each installed package that the dependencies lead to. Default: `false`.
   */
  readonly readDependencies?: boolean;
  /**
   * Tags facts and declarations in matching test files with {@link TAG_TEST} (`"test"`), so
   * rules, layers and onion architectures can leave them out with `exceptInTestCode()`.
   *
   * - `true`: matches `**\/*.test.*`, `**\/*.spec.*`, and `**\/__tests__/**`.
   * - A list of patterns: matches files whose path relative to `root` matches any pattern.
   *
   * Default: `false` (no test tags are emitted).
   */
  readonly testFiles?: boolean | readonly string[];
  /**
   * File patterns relative to `root` that define the public entry point(s) of the package,
   * for `items(..).exported()` and `mustBeExported()`.
   *
   * When omitted, entry points are discovered automatically from `package.json` (`exports`,
   * `main`, `module`, `source`), falling back to `src/index.*` or `index.*` in each package
   * directory when present.
   */
  readonly entryPoints?: readonly string[];
  /**
   * Includes stylesheets (`.css`, `.scss`, `.sass`, `.less`, `.pcss`, `.styl`) as units of
   * the project, resolves imports of them from TypeScript/JavaScript files, and extracts
   * `@import`, `@use`, and `@forward` references between stylesheets and packages (as well
   * as `<style>` blocks inside `.svelte`, `.vue`, and `.astro` files when `components` is
   * also enabled).
   *
   * Default: `false` (stylesheets are not added to `project.files`).
   */
  readonly styles?: boolean;
  /**
   * Tags facts and declarations in files with a leading `"use client"` or `"use server"`
   * directive with {@link TAG_USE_CLIENT} (`"use-client"`) or {@link TAG_USE_SERVER}
   * (`"use-server"`), and populates {@link Project.clientFiles} and
   * {@link Project.serverFiles}. Rules can ignore either side with `exceptInClientCode()`
   * or `exceptInServerCode()`.
   *
   * Default: `false` (no directive tags are emitted).
   */
  readonly directives?: boolean;
  /**
   * Keeps the facts of the load in a file, and uses them again in the next load when nothing
   * that the load read has changed. `true` keeps them in `node_modules/.cache/archrules` of the
   * root, and a text names another directory.
   *
   * The facts are made again when one of these changes: the text of a file that the load
   * read, which are the files of the program with the declaration files of the packages, the
   * tsconfig files and what they extend, the `package.json` files of the project, the
   * component files and the stylesheets; the names of the files below the root and below the directory of each
   * tsconfig file, outside `node_modules` and `.git`; the names of the installed packages
   * and a lockfile, there and in the directories above; the options of the load; and the
   * versions of archrules, of TypeScript and of the runtime.
   *
   * A file that is added outside those directories, where an import then finds it, does not
   * make them again: delete the directory then. `loadProjectFromMemory` keeps nothing.
   * Default: `false`.
   */
  readonly cache?: boolean | string;
}

/** The tag of facts and declarations in test files (projects loaded with `testFiles`). */
export const TAG_TEST = "test";
/** The tag of facts and declarations in `"use client"` files (projects loaded with `directives: true`). */
export const TAG_USE_CLIENT = "use-client";
/** The tag of facts and declarations in `"use server"` files (projects loaded with `directives: true`). */
export const TAG_USE_SERVER = "use-server";

const DEFAULT_TEST_PATTERNS: readonly string[] = ["**/*.test.*", "**/*.spec.*", "**/__tests__/**"];

/** One or more analysed TypeScript projects. */
export class Project {
  /** The directory that file paths are relative to. */
  readonly root: string;
  /** The tsconfig files that were loaded, also those found through `references`. */
  readonly configFiles: readonly string[];
  /** The facts, for the core. */
  readonly facts: FactSet;
  /** Relative paths of files with a `"use client"` directive (empty unless `directives: true`). */
  readonly clientFiles: readonly string[];
  /** Relative paths of files with a `"use server"` directive (empty unless `directives: true`). */
  readonly serverFiles: readonly string[];

  /** @internal */
  constructor(
    root: string,
    configFiles: readonly string[],
    facts: FactSet,
    clientFiles: readonly string[] = [],
    serverFiles: readonly string[] = [],
  ) {
    this.root = root;
    this.configFiles = configFiles;
    this.facts = facts;
    this.clientFiles = clientFiles;
    this.serverFiles = serverFiles;
  }

  /** The paths of all files, relative to the root, such as `src/app/main.ts`. */
  get files(): string[] {
    return this.facts.units.map((unit) => unit.join("/"));
  }
}

/**
 * Loads the project of a tsconfig file, and the projects it names in `references`. A
 * directory stands for its `tsconfig.json`, or for its `jsconfig.json` when it has none. A
 * directory with neither is read with default options: all its files below it except
 * `node_modules`, JavaScript too, with the resolution of a bundler, which finds `./db` and
 * `./db.js` alike. A JavaScript project is also read through a tsconfig file with `allowJs`.
 *
 * Imports are resolved by the installed TypeScript compiler, with the options of the project
 * that owns the file: `paths`, package `exports` and `imports`, and project references.
 */
export function loadProject(tsconfig: string | readonly string[], options: LoadOptions = {}): Project {
  const inputs = (typeof tsconfig === "string" ? [tsconfig] : [...tsconfig]).map((input) => path.resolve(input));
  const { cache, ...rest } = options;
  if (cache === undefined || cache === false) {
    return revived(load(inputs, rest, false).project);
  }
  const first = inputs[0];
  if (first === undefined) {
    throw new Error("archrules: loadProject needs a tsconfig file");
  }
  const root = path.resolve(rest.root ?? (isDirectory(first) ? first : path.dirname(first)));
  const directory = cache === true ? path.join(root, "node_modules", ".cache", "archrules") : path.resolve(cache);
  const key = { archrules: OWN_VERSION, typescript: compilerVersion, runtime: process.versions, inputs, options: sorted(rest) };
  const project = kept(directory, key, () => {
    const loaded = load(inputs, rest, true);
    // A file that is added below the root or beside a tsconfig file can be a file of the project.
    const trees = [loaded.project.root, ...loaded.project.configFiles.map((file) => path.dirname(file))];
    return { value: loaded.project, read: loaded.read, trees: [...new Set(trees)].sort() };
  });
  return revived(project);
}

/** The version of this package: facts of another version are not used again. */
const OWN_VERSION = (createRequire(import.meta.url)("../../package.json") as { version: string }).version;

/** The fields of a project as plain data, which a file or another process can hold. */
type ProjectData = Pick<Project, "root" | "configFiles" | "facts" | "clientFiles" | "serverFiles">;

/** What a load gives: the project, and the absolute paths that the load read or asked about. @internal */
export interface Loaded {
  readonly project: ProjectData;
  readonly read: readonly string[];
}

function revived(data: ProjectData): Project {
  return data instanceof Project ? data : new Project(data.root, data.configFiles, data.facts, data.clientFiles, data.serverFiles);
}

/** The value with the keys of each object in order, so that equal options give equal text. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, inner]) => [name, sorted(inner)]),
    );
  }
  return value;
}

function isDirectory(file: string): boolean {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Loads in this process, or in a process of Node when the compiler cannot run in this one:
 * the client of the native compiler reads a handle that Bun does not have.
 */
function load(inputs: readonly string[], options: LoadOptions, track: boolean): Loaded {
  if (nativeCompiler && process.versions["bun"] !== undefined) {
    return loadInNode({ inputs, options, track }) as Loaded;
  }
  return loadHere(inputs, options, track);
}

/** Loads in this process. @internal */
export function loadHere(inputs: readonly string[], options: LoadOptions, track = false): Loaded {
  // The directories of the configs that archrules writes for directories without one.
  const written: string[] = [];
  if (!track) {
    return { project: loadNoted(inputs, options, undefined, written), read: [] };
  }
  // The files of the programs, which the compiler read, and their package manifests.
  const compiled = new Set<string>();
  const { result: project, paths } = noting(() => loadNoted(inputs, options, compiled, written));
  const synthetic = (file: string): boolean => written.some((dir) => file === dir || file.startsWith(`${dir}${path.sep}`));
  return { project, read: [...new Set([...paths, ...compiled])].filter((file) => !synthetic(file)).sort() };
}

function loadNoted(inputs: readonly string[], options: LoadOptions, compiled: Set<string> | undefined, written: string[]): Project {
  try {
    const given = inputs.map((input) => configPath(input, written));
    const first = given[0];
    if (first === undefined) {
      throw new Error("archrules: loadProject needs a tsconfig file");
    }
    const configFiles = withReferences(given.map(({ file }) => file));
    const root = path.resolve(options.root ?? first.directory);

    const extensions = options.components === true ? [...COMPONENT_EXTENSIONS] : options.components === false ? [] : [...(options.components ?? [])];
    const session = openProjects(root, configFiles, extensions.length > 0 ? componentFiles(extensions) : undefined);
    let project: Project;
    try {
      const own = configFiles.filter((file) => !written.includes(path.dirname(file)));
      if (compiled !== undefined) {
        for (const opened of session.projects) {
          for (const file of opened.allFiles) {
            compiled.add(file);
          }
        }
        notePackageManifests(compiled);
        noteExtended(own);
      }
      const members = options.resolveMembers === true || options.followImplementations === true;
      const testPatterns =
        options.testFiles === true
          ? DEFAULT_TEST_PATTERNS
          : Array.isArray(options.testFiles) && options.testFiles.length > 0
            ? options.testFiles
            : undefined;
      const { facts, clientFiles, serverFiles } = analyse(
        root,
        session.projects,
        members,
        options.followImplementations === true,
        options.resolveUses === true,
        extensions,
        testPatterns,
        options.entryPoints,
        options.styles === true,
        options.directives === true,
      );
      project = new Project(root, own, options.readDependencies === true ? withDependencies(root, facts) : facts, clientFiles, serverFiles);
    } finally {
      session.close();
    }
    if (written.length > 0 && project.facts.units.length === 0) {
      throw new Error(`archrules: ${root} has no tsconfig.json, no jsconfig.json and no JavaScript or TypeScript files.`);
    }
    return project;
  } finally {
    for (const directory of written) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}

/**
 * Loads an in-memory TypeScript or JavaScript project from a map of relative file paths to
 * source text, mirroring Rust's `Crate::from_memory`.
 *
 * When `files` does not include a `tsconfig.json` or `jsconfig.json`, a default config with
 * bundler module resolution is provided automatically.
 */
export function loadProjectFromMemory(files: Readonly<Record<string, string>>, options: LoadOptions = {}): Project {
  const entries = Object.entries(files);
  if (entries.length === 0) {
    throw new Error("archrules: loadProjectFromMemory needs at least one file");
  }
  const directory = mkdtempSync(path.join(tmpdir(), "archrules-memory-"));
  try {
    let hasConfig = false;
    for (const [relative, content] of entries) {
      const clean = relative.replaceAll("\\", "/");
      if (clean.length === 0 || path.isAbsolute(clean) || path.posix.normalize(clean).startsWith("..")) {
        throw new Error(`archrules: loadProjectFromMemory path \`${relative}\` must stay inside the project`);
      }
      if (clean === "tsconfig.json" || clean === "jsconfig.json") {
        hasConfig = true;
      }
      const target = path.join(directory, clean);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    if (!hasConfig) {
      writeFileSync(
        path.join(directory, "tsconfig.json"),
        JSON.stringify({ compilerOptions: defaultCompilerOptions(), include: ["**/*"] }),
      );
    }
    // The directory is new for each call, so its facts would never be used again.
    return loadProject(directory, { ...options, root: directory, cache: false });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * Loads all projects of a monorepo workspace in `dir` by reading `pnpm-workspace.yaml` or the
 * `"workspaces"` field of `package.json` and discovering each member's `tsconfig.json` or
 * `jsconfig.json` (plus any project `references`).
 */
export function loadWorkspace(dir: string, options: LoadOptions = {}): Project {
  const root = path.resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`archrules: ${root} is not a directory`);
  }
  const patterns = workspacePatterns(root);
  if (patterns === undefined) {
    throw new Error(`archrules: ${root} has no pnpm-workspace.yaml and no "workspaces" in package.json`);
  }
  const positive = patterns.filter((pattern) => !pattern.startsWith("!")).map((pattern) => compilePathGlob(pattern));
  const negative = patterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => compilePathGlob(pattern.slice(1)));
  const memberDirs = findWorkspaceDirs(root, positive, negative);
  const configs: string[] = [];
  for (const memberDir of memberDirs) {
    const found = ["tsconfig.json", "jsconfig.json"].map((name) => path.join(memberDir, name)).find((candidate) => existsSync(candidate));
    if (found !== undefined) {
      configs.push(found);
    }
  }
  if (configs.length === 0) {
    throw new Error(`archrules: no workspace member under ${root} has a tsconfig.json or jsconfig.json`);
  }
  return loadProject(configs, { root, ...options });
}

/** Compiler options for synthetic configs, compatible with TypeScript 5.0+, 6 and 7. */
function defaultCompilerOptions(): Record<string, unknown> {
  const [majorText, minorText] = compilerVersion.split(".");
  const major = Number(majorText);
  const minor = Number(minorText);
  if (major === 5 && minor < 4) {
    return { allowJs: true, module: "esnext", moduleResolution: "bundler", noEmit: true, types: [] };
  }
  return { allowJs: true, module: "preserve", noEmit: true, types: [] };
}

/** Reads workspace glob patterns from `pnpm-workspace.yaml` or `package.json` `"workspaces"`. */
function workspacePatterns(root: string): string[] | undefined {
  const pnpmFile = path.join(root, "pnpm-workspace.yaml");
  if (existsSync(pnpmFile)) {
    const parsed = parsePnpmWorkspace(readFileSync(pnpmFile, "utf8"));
    if (parsed.length > 0) {
      return parsed;
    }
  }
  const pkgFile = path.join(root, "package.json");
  if (existsSync(pkgFile)) {
    const manifest = JSON.parse(readFileSync(pkgFile, "utf8")) as { workspaces?: unknown };
    if (Array.isArray(manifest.workspaces)) {
      return manifest.workspaces.filter((entry): entry is string => typeof entry === "string");
    }
    if (
      typeof manifest.workspaces === "object" &&
      manifest.workspaces !== null &&
      Array.isArray((manifest.workspaces as { packages?: unknown }).packages)
    ) {
      return (manifest.workspaces as { packages: unknown[] }).packages.filter((entry): entry is string => typeof entry === "string");
    }
  }
  return undefined;
}

/** Extracts the `packages:` list from `pnpm-workspace.yaml` without external YAML dependencies. */
function parsePnpmWorkspace(text: string): string[] {
  const patterns: string[] = [];
  let inPackages = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    if (!rawLine.startsWith(" ") && !rawLine.startsWith("\t")) {
      inPackages = /^packages\s*:/.test(trimmed);
      continue;
    }
    if (inPackages && trimmed.startsWith("-")) {
      let item = trimmed.slice(1).trim();
      const comment = item.indexOf(" #");
      if (comment !== -1) {
        item = item.slice(0, comment).trim();
      }
      if ((item.startsWith('"') && item.endsWith('"')) || (item.startsWith("'") && item.endsWith("'"))) {
        item = item.slice(1, -1);
      }
      if (item !== "") {
        patterns.push(item.replace(/\/+$/, ""));
      }
    }
  }
  return patterns;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "target"]);

/** Walks `root` to find member directories matching `positive` and not matching `negative`. */
function findWorkspaceDirs(root: string, positive: readonly RegExp[], negative: readonly RegExp[]): string[] {
  const found: string[] = [];
  const walk = (current: string, rel: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) {
        continue;
      }
      const nextRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const nextAbs = path.join(current, entry.name);
      if (negative.some((pattern) => pattern.test(nextRel))) {
        continue;
      }
      if (positive.some((pattern) => pattern.test(nextRel))) {
        found.push(nextAbs);
      }
      walk(nextAbs, nextRel);
    }
  };
  walk(root, "");
  found.sort(compare);
  return found;
}

/** Compiles a POSIX path glob (`*` within a segment, `**` across segments) to a RegExp. */
function compilePathGlob(glob: string): RegExp {
  const normalized = glob.replace(/^\.\//, "").replace(/\/+$/, "");
  const segments = normalized.split("/").filter((seg, i, all) => !(seg === "**" && all[i - 1] === "**"));
  const parts: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] as string;
    if (seg === "**") {
      if (i === 0 && i === segments.length - 1) {
        parts.push(".*");
      } else if (i === 0) {
        parts.push("(?:.*/)?");
      } else if (i === segments.length - 1) {
        parts.push("(?:/.*)?");
      } else {
        parts.push("/(?:.*/)?");
      }
    } else {
      const escaped = seg.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*");
      parts.push(i === 0 || segments[i - 1] === "**" ? escaped : `/${escaped}`);
    }
  }
  return new RegExp(`^${parts.join("")}$`);
}

/** A config file to load, and the directory that file paths are relative to by default. */
interface ConfigPath {
  readonly file: string;
  readonly directory: string;
}

/**
 * The config file of a path: the file itself, or in a directory its `tsconfig.json`, else
 * its `jsconfig.json`, which a JavaScript project has. For a directory with neither, a
 * config with default options is written to a new directory, which is added to `written`.
 * Without `written`, as for a project reference, such a directory is an error.
 */
function configPath(file: string, written?: string[]): ConfigPath {
  const absolute = path.resolve(file);
  if (!existsSync(absolute)) {
    throw new Error(`archrules: ${absolute} does not exist`);
  }
  if (!statSync(absolute).isDirectory()) {
    return { file: absolute, directory: path.dirname(absolute) };
  }
  const found = ["tsconfig.json", "jsconfig.json"].map((name) => path.join(absolute, name)).find((candidate) => existsSync(candidate));
  if (found !== undefined) {
    return { file: found, directory: absolute };
  }
  if (written === undefined) {
    throw new Error(`archrules: ${absolute} has no tsconfig.json and no jsconfig.json.`);
  }
  const directory = mkdtempSync(path.join(tmpdir(), "archrules-config-"));
  written.push(directory);
  const glob = absolute.split(path.sep).join("/");
  const config = {
    compilerOptions: defaultCompilerOptions(),
    // A wildcard of the compiler leaves out `node_modules`.
    include: [`${glob}/**/*`],
  };
  const configFile = path.join(directory, "jsconfig.json");
  writeFileSync(configFile, JSON.stringify(config));
  return { file: configFile, directory: absolute };
}

/** Adds the projects that the given tsconfig files name in `references`, at any depth. */
function withReferences(configFiles: readonly string[]): string[] {
  const all: string[] = [];
  const pending = [...configFiles];
  while (pending.length > 0) {
    const file = pending.shift() as string;
    if (all.includes(file)) {
      continue;
    }
    all.push(file);
    const config = parseJsonWithComments(readFileSync(file, "utf8"), file) as { references?: unknown };
    if (Array.isArray(config.references)) {
      for (const reference of config.references as { path?: unknown }[]) {
        if (typeof reference.path === "string") {
          pending.push(configPath(path.resolve(path.dirname(file), reference.path)).file);
        }
      }
    }
  }
  return all;
}

/**
 * Notes candidate `package.json` paths above the files that the compiler read (including
 * installed packages in `node_modules`), whether present or absent, so editing or adding a
 * manifest that changes `"exports"`, `"types"`, or `"main"` invalidates the kept facts (`cache.ts`).
 */
function notePackageManifests(compiled: Set<string>): void {
  const seen = new Set<string>();
  for (const file of [...compiled]) {
    let dir = path.dirname(file);
    while (!seen.has(dir)) {
      seen.add(dir);
      compiled.add(path.join(dir, "package.json"));
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
}

/**
 * Reads the files that the given tsconfig files extend, at any depth. The compiler reads
 * them itself; reading them here notes them, so that a change to one is seen (`cache.ts`).
 */
function noteExtended(configFiles: readonly string[]): void {
  const seen = new Set<string>();
  const pending = [...configFiles];
  while (pending.length > 0) {
    const file = pending.pop() as string;
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    let config: { extends?: unknown };
    try {
      config = parseJsonWithComments(readFileSync(file, "utf8"), file) as { extends?: unknown };
    } catch {
      continue;
    }
    for (const base of Array.isArray(config.extends) ? (config.extends as unknown[]) : [config.extends]) {
      if (typeof base !== "string") {
        continue;
      }
      // A relative path names a file, with or without `.json`. Another name is of a package.
      const relative = base.startsWith(".") || path.isAbsolute(base);
      const candidates = relative ? [path.resolve(path.dirname(file), base)] : [];
      if (relative && !base.endsWith(".json")) {
        candidates.push(`${candidates[0]}.json`);
      }
      if (!relative) {
        const pkgManifest = findPackageManifest(path.dirname(file), base);
        if (pkgManifest !== undefined) {
          try {
            const manifest = JSON.parse(readFileSync(pkgManifest, "utf8")) as { tsconfig?: unknown };
            if (typeof manifest.tsconfig === "string") {
              const selected = path.resolve(path.dirname(pkgManifest), manifest.tsconfig);
              candidates.push(selected);
              if (!selected.endsWith(".json")) {
                candidates.push(`${selected}.json`);
              }
            }
          } catch {
            // Unreadable manifest; fall through to Node resolution.
          }
        }
        for (const name of [base, `${base}.json`, `${base}/tsconfig.json`]) {
          try {
            candidates.push(createRequire(file).resolve(name));
          } catch {
            // The name is not of this form.
          }
        }
      }
      pending.push(...candidates.filter((candidate) => existsSync(candidate) && statSync(candidate).isFile()));
    }
  }
}

/** Finds `<dir>/node_modules/<specifier>/package.json` walking up from `start`, noting each check. */
function findPackageManifest(start: string, specifier: string): string | undefined {
  let dir = start;
  for (;;) {
    const manifest = path.join(dir, "node_modules", specifier, "package.json");
    if (existsSync(manifest) && statSync(manifest).isFile()) {
      return manifest;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/** Parses JSON that may have comments and trailing commas, as tsconfig files do. */
export function parseJsonWithComments(text: string, file: string): unknown {
  let plain = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index] as string;
    const next = text[index + 1];
    if (char === '"') {
      const start = index;
      index += 1;
      while (index < text.length && text[index] !== '"') {
        index += text[index] === "\\" ? 2 : 1;
      }
      index += 1;
      plain += text.slice(start, index);
    } else if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") {
        index += 1;
      }
    } else if (char === "/" && next === "*") {
      const end = text.indexOf("*/", index + 2);
      index = end === -1 ? text.length : end + 2;
    } else {
      plain += char;
      index += 1;
    }
  }
  try {
    return JSON.parse(plain.replace(/,(\s*[}\]])/g, "$1"));
  } catch (error) {
    throw new Error(`archrules: cannot read ${file}: ${(error as Error).message}`);
  }
}

interface KnownUnit {
  readonly path: Path;
  readonly file: string;
}

interface Unit extends KnownUnit {
  readonly project: CompilerProject;
  readonly componentFile?: string;
}

/** The facts with the `package.json` files of the project as units, and what they name as references. */
function withDependencies(root: string, facts: FactSet): FactSet {
  const files = facts.units.map((unit) => path.resolve(root, ...unit));
  const found = dependencyFacts(root, files);
  // The units stay in the order of their paths, and each keeps its number of lines.
  const lines = facts.unitLines ?? [];
  const units = [...facts.units.map((unit, index) => ({ path: unit, lines: lines[index] ?? 0 })), ...found.units];
  units.sort((a, b) => compare(a.path.join("/"), b.path.join("/")));
  return {
    ...facts,
    units: units.map((unit) => unit.path),
    unitLines: units.map((unit) => unit.lines),
    unitFiles: units.map((unit) => unit.path.join("/")),
    items: [...facts.items, ...found.declarations.map((declaration) => declaration.path)],
    kinds: [...facts.kinds, ...DEPENDENCY_KINDS],
    facts: [...facts.facts, ...found.facts],
    declarations: [...(facts.declarations ?? []), ...found.declarations],
    itemKinds: [...(facts.itemKinds ?? []), PACKAGE_ITEM_KIND],
    properties: [...PACKAGE_PROPERTIES],
  };
}

function analyse(
  root: string,
  projects: readonly CompilerProject[],
  members: boolean,
  implementations: boolean,
  nameUses: boolean,
  components: readonly ComponentExtension[],
  testPatterns: readonly string[] | undefined,
  entryPoints: readonly string[] | undefined,
  includeStyles: boolean,
  includeDirectives: boolean,
): { readonly facts: FactSet; readonly clientFiles: readonly string[]; readonly serverFiles: readonly string[] } {
  // A file belongs to the first project that has it. Its imports are resolved there.
  const units = new Map<string, Unit>();
  for (const project of projects) {
    for (const file of project.ownFiles) {
      // A component file is a unit under its own name, not under the name that the compiler has for it.
      const component = components.length > 0 && !existsSync(file) ? componentOf(file, components) : undefined;
      const relative = path.relative(root, component?.file ?? file).split(path.sep).join("/");
      if (!units.has(file) && !relative.startsWith("../") && !path.isAbsolute(relative)) {
        units.set(file, { path: relative.split("/"), file, project, ...(component !== undefined ? { componentFile: component.file } : {}) });
      }
    }
  }
  const ordered = [...units.values()].sort((a, b) => compare(a.path.join("/"), b.path.join("/")));
  const compilerPaths = new Set(ordered.map((unit) => unit.path.join("/")));
  const styleUnits: KnownUnit[] = includeStyles ? discoverStyleUnits(root, compilerPaths) : [];
  const lookup = new UnitLookup(root, [...ordered, ...styleUnits]);
  const testMatchers = testPatterns?.map(compilePathGlob);
  const entryUnits = discoverEntryUnits(root, projects, ordered, entryPoints);

  const facts: Fact[] = [];
  const items: Path[] = [];
  const outside = new OutsideModules();
  const declarations: Declaration[] = [];
  const unitLines: number[] = [];
  const exportedKeys = new Set<string>();
  const exportedDefaultUnits = new Set<string>();
  const clientFiles: string[] = [];
  const serverFiles: string[] = [];
  for (const unit of ordered) {
    const sourceFile = unit.project.sourceFile(unit.file);
    if (sourceFile === undefined) {
      unitLines.push(0);
      continue;
    }
    unitLines.push(countLines(sourceFile.text));
    const rel = unit.path.join("/");
    const isTest = testMatchers !== undefined && testMatchers.some((matcher) => matcher.test(rel));
    const directive = includeDirectives ? fileDirective(sourceFile) : undefined;
    if (directive === TAG_USE_CLIENT) {
      clientFiles.push(rel);
    } else if (directive === TAG_USE_SERVER) {
      serverFiles.push(rel);
    }
    const fileTags: string[] = [];
    if (isTest) {
      fileTags.push(TAG_TEST);
    }
    if (directive !== undefined) {
      fileTags.push(directive);
    }
    const isEntry = entryUnits.has(rel);
    const found = factsOfFile(unit, sourceFile, lookup, members, nameUses, fileTags, isEntry, outside);
    if (includeStyles && unit.componentFile !== undefined && existsSync(unit.componentFile)) {
      const rawComponent = readFileSync(unit.componentFile, "utf8");
      for (const styleImport of parseComponentStyles(rawComponent)) {
        found.facts.push(styleFact(unit.path, rel, unit.componentFile, styleImport, fileTags, lookup));
      }
    }
    for (const name of found.exportNames) {
      items.push([...unit.path, exportSegment(name)]);
    }
    for (const target of found.exportedTargets) {
      exportedKeys.add(target.join("\0"));
    }
    for (const defaultUnit of found.exportedDefaultUnits) {
      exportedDefaultUnits.add(defaultUnit.join("\0"));
    }
    found.facts.sort((a, b) => a.line - b.line || a.column - b.column);
    facts.push(...found.facts);
    declarations.push(...found.declarations);
    // The client of the native compiler keeps each tree that it gave. A large project has
    // more trees than fit in memory, and no file is read twice.
    unit.project.forgetSourceFiles();
  }

  if (exportedKeys.size > 0 || exportedDefaultUnits.size > 0) {
    for (let i = 0; i < declarations.length; i += 1) {
      const declaration = declarations[i] as Declaration;
      const isExported =
        exportedKeys.has(declaration.path.join("\0")) ||
        (declaration.modifiers.includes("default") && exportedDefaultUnits.has(declaration.unit.join("\0")));
      if (isExported) {
        declarations[i] = {
          ...declaration,
          relations: [...declaration.relations, { relation: "exported", target: declaration.unit }],
        };
      }
    }
  }

  addAssignable(declarations);
  if (implementations) {
    addImplementations(facts, declarations);
  }

  const tags: string[] = [];
  if (testMatchers !== undefined) {
    tags.push(TAG_TEST);
  }
  if (includeDirectives) {
    tags.push(TAG_USE_CLIENT, TAG_USE_SERVER);
  }

  const listed = outside.listed(facts);
  let factSet: FactSet = {
    separator: "/",
    units: ordered.map((unit) => unit.path),
    unitLines,
    unitFiles: ordered.map((unit) => unit.path.join("/")),
    items: [...items, ...listed.items],
    closed: listed.closed,
    kinds: members ? [...KINDS, MEMBER_KIND] : [...KINDS],
    markers: [...MARKERS],
    tags,
    facts,
    declarations,
    itemKinds: [...ITEM_KINDS],
    memberKinds: [...MEMBER_KINDS],
    visibilities: [...VISIBILITIES],
    relations: [...RELATIONS],
    modifiers: [...MODIFIERS],
    attachedPrefixes: ATTACHED_PREFIXES,
    hiddenPrefixes: HIDDEN_PREFIXES,
  };
  if (styleUnits.length > 0) {
    const styleEntries: { readonly path: Path; readonly lines: number }[] = [];
    for (const styleUnit of styleUnits) {
      const text = readFileSync(styleUnit.file, "utf8");
      const rel = styleUnit.path.join("/");
      const isTest = testMatchers !== undefined && testMatchers.some((matcher) => matcher.test(rel));
      const styleTags: readonly string[] = isTest ? [TAG_TEST] : [];
      styleEntries.push({ path: styleUnit.path, lines: countLines(text) });
      facts.push(...parseStyleImports(text).map((imp) => styleFact(styleUnit.path, rel, styleUnit.file, imp, styleTags, lookup)));
    }
    const combined = [
      ...ordered.map((unit, index) => ({ path: unit.path, lines: unitLines[index] ?? 0 })),
      ...styleEntries,
    ].sort((a, b) => compare(a.path.join("/"), b.path.join("/")));
    factSet = {
      ...factSet,
      units: combined.map((entry) => entry.path),
      unitLines: combined.map((entry) => entry.lines),
      unitFiles: combined.map((entry) => entry.path.join("/")),
    };
  }

  return { facts: factSet, clientFiles, serverFiles };
}

/** Walks `root` to find stylesheet files that are not already compiler units. */
function discoverStyleUnits(root: string, existingPaths: ReadonlySet<string>): KnownUnit[] {
  const found: KnownUnit[] = [];
  const walk = (current: string, rel: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          walk(path.join(current, entry.name), rel === "" ? entry.name : `${rel}/${entry.name}`);
        }
        continue;
      }
      if (!entry.isFile() || !isStyleFile(entry.name)) {
        continue;
      }
      const nextRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (!existingPaths.has(nextRel)) {
        found.push({ path: nextRel.split("/"), file: path.join(current, entry.name) });
      }
    }
  };
  walk(root, "");
  found.sort((a, b) => compare(a.path.join("/"), b.path.join("/")));
  return found;
}

/** Builds a reference fact for one stylesheet `@import`/`@use`/`@forward` or `<style src>`. */
function styleFact(
  unitPath: Path,
  file: string,
  fromFile: string,
  imp: StyleImport,
  tags: readonly string[],
  lookup: UnitLookup,
): Fact {
  const resolved = resolveStyleSpecifier(imp.specifier, fromFile, lookup);
  return {
    unit: unitPath,
    file,
    line: imp.line,
    column: imp.column,
    tags: [...tags],
    ...(resolved.note !== undefined ? { note: resolved.note } : {}),
    what: { type: "reference", target: resolved.target, aliases: [], kind: "import", certainty: "exact" },
  };
}

/** Resolves a stylesheet specifier to a project stylesheet unit or an npm package. */
function resolveStyleSpecifier(
  specifier: string,
  fromFile: string,
  lookup: UnitLookup,
): { readonly target: Path; readonly note?: string } {
  const clean = specifier.trim().replace(/[?#].*$/, "");
  const isRootRelative = clean.startsWith("/");
  const basePath = isRootRelative ? path.join(lookup.root, clean.slice(1)) : path.resolve(path.dirname(fromFile), clean);
  if (!clean.startsWith("~")) {
    const matched = probeStyleUnit(basePath, path.extname(fromFile).toLowerCase(), lookup);
    if (matched !== undefined) {
      return { target: matched.path };
    }
  }
  if (isRelative(clean) || isRootRelative) {
    const target = path.relative(lookup.root, basePath).split(path.sep);
    const exists = existsSync(basePath) && statSync(basePath).isFile();
    return exists ? { target } : { target, note: NOT_RESOLVED };
  }
  const pkgSpec = clean.startsWith("~") ? clean.slice(1) : clean;
  const segments = pkgSpec.split("/");
  const pkgCount = pkgSpec.startsWith("@") ? 2 : 1;
  return { target: [packageSegment(segments.slice(0, pkgCount).join("/")), ...segments.slice(pkgCount)] };
}

/** Looks up a stylesheet unit by exact path, extension completion, Sass `_partial`, or directory index. */
function probeStyleUnit(basePath: string, preferredExt: string, lookup: UnitLookup): KnownUnit | undefined {
  const exact = lookup.unit(basePath);
  if (exact !== undefined) {
    return exact;
  }
  const extensions = STYLE_EXTENSIONS.includes(preferredExt as (typeof STYLE_EXTENSIONS)[number])
    ? [preferredExt, ...STYLE_EXTENSIONS.filter((ext) => ext !== preferredExt)]
    : [...STYLE_EXTENSIONS];
  const dir = path.dirname(basePath);
  const name = path.basename(basePath);
  const candidates: string[] = [];
  for (const ext of extensions) {
    candidates.push(basePath + ext);
  }
  if (!name.startsWith("_")) {
    candidates.push(path.join(dir, `_${name}`));
    for (const ext of extensions) {
      candidates.push(path.join(dir, `_${name}${ext}`));
    }
  }
  for (const ext of extensions) {
    candidates.push(path.join(basePath, `index${ext}`));
    candidates.push(path.join(basePath, `_index${ext}`));
  }
  for (const candidate of candidates) {
    const hit = lookup.unit(candidate);
    if (hit !== undefined) {
      return hit;
    }
  }
  return undefined;
}

/**
 * Reads the ECMAScript directive prologue from the compiler's parsed statements and returns
 * {@link TAG_USE_CLIENT} or {@link TAG_USE_SERVER} if `"use client"` or `"use server"` is present.
 */
function fileDirective(sourceFile: SourceFile): typeof TAG_USE_CLIENT | typeof TAG_USE_SERVER | undefined {
  let found: typeof TAG_USE_CLIENT | typeof TAG_USE_SERVER | undefined;
  let stopped = false;
  sourceFile.forEachChild((child) => {
    if (stopped || found !== undefined) {
      return;
    }
    if (child.kind !== SyntaxKind.ExpressionStatement) {
      stopped = true;
      return;
    }
    const expr = (child as { readonly expression?: Node }).expression;
    if (expr === undefined || expr.kind !== SyntaxKind.StringLiteral) {
      stopped = true;
      return;
    }
    // Check raw source text so escaped string literals (e.g. `"use\x20client"`) do not match.
    const raw = sourceFile.text.slice(expr.getStart(sourceFile), expr.end);
    if (raw === '"use client"' || raw === "'use client'") {
      found = TAG_USE_CLIENT;
    } else if (raw === '"use server"' || raw === "'use server'") {
      found = TAG_USE_SERVER;
    }
  });
  return found;
}

const ENTRY_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** Finds the relative unit paths that act as public package entry points for `exported()` / `mustBeExported()`. */
function discoverEntryUnits(
  root: string,
  projects: readonly CompilerProject[],
  ordered: readonly Unit[],
  explicit: readonly string[] | undefined,
): Set<string> {
  const relSet = new Set(ordered.map((unit) => unit.path.join("/")));
  const entries = new Set<string>();
  if (explicit !== undefined) {
    const matchers = explicit.map(compilePathGlob);
    for (const rel of relSet) {
      if (matchers.some((matcher) => matcher.test(rel))) {
        entries.add(rel);
      }
    }
    return entries;
  }
  // Collect candidate package directories (root + directory of each loaded tsconfig).
  const pkgDirs = new Set<string>([root]);
  for (const project of projects) {
    const dir = path.dirname(project.configFile);
    if (!path.relative(root, dir).startsWith("..")) {
      pkgDirs.add(dir);
    }
  }
  const matchSingle = (pkgDir: string, target: string): string | undefined => {
    const stripped = target.replace(/^\.\//, "");
    const abs = path.resolve(pkgDir, stripped);
    const rel = path.relative(root, abs).split(path.sep).join("/");
    if (relSet.has(rel)) {
      return rel;
    }
    const stem = rel.replace(/\.(?:d\.[cm]?ts|[cm]?js)$/, "");
    const candidates = [stem];
    const distMatch = /^(.*\/)?(?:dist|build|lib|out)\/(.+)$/.exec(stem);
    if (distMatch !== null) {
      candidates.push(`${distMatch[1] ?? ""}src/${distMatch[2]}`, `${distMatch[1] ?? ""}${distMatch[2]}`);
    }
    for (const base of candidates) {
      for (const ext of ENTRY_EXTENSIONS) {
        if (relSet.has(`${base}${ext}`)) {
          return `${base}${ext}`;
        }
      }
    }
    return undefined;
  };
  const matchWildcard = (pkgDir: string, target: string): Map<string, string> => {
    const stripped = target.replace(/^\.\//, "");
    const abs = path.resolve(pkgDir, stripped);
    const rel = path.relative(root, abs).split(path.sep).join("/");
    const byCapture = new Map<string, string>();
    const matchedFiles = new Set<string>();
    const collectTier = (patterns: readonly string[]): void => {
      for (const pattern of patterns) {
        const parts = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
        if (parts.length < 2) {
          continue;
        }
        const re = new RegExp(`^${parts[0] as string}(.+)${parts.slice(1).join("(?:\\1)")}$`);
        for (const candidate of relSet) {
          if (matchedFiles.has(candidate)) {
            continue;
          }
          const hit = re.exec(candidate);
          if (hit !== null) {
            matchedFiles.add(candidate);
            if (!byCapture.has(hit[1] as string)) {
              byCapture.set(hit[1] as string, candidate);
            }
          }
        }
      }
    };
    collectTier([rel]);
    const stem = rel.replace(/\.(?:d\.[cm]?ts|[cm]?js)$/, "");
    collectTier(ENTRY_EXTENSIONS.map((ext) => `${stem}${ext}`));
    const distMatch = /^(.*\/)?(?:dist|build|lib|out)\/(.+)$/.exec(stem);
    if (distMatch !== null) {
      collectTier(ENTRY_EXTENSIONS.map((ext) => `${distMatch[1] ?? ""}src/${distMatch[2]}${ext}`));
      collectTier(ENTRY_EXTENSIONS.map((ext) => `${distMatch[1] ?? ""}${distMatch[2]}${ext}`));
    }
    return byCapture;
  };
  for (const pkgDir of pkgDirs) {
    let foundInDir = false;
    const pkgFile = path.join(pkgDir, "package.json");
    if (existsSync(pkgFile)) {
      try {
        const manifest = JSON.parse(readFileSync(pkgFile, "utf8")) as Record<string, unknown>;
        const hasExports = manifest["exports"] !== undefined && manifest["exports"] !== null;
        if (hasExports) {
          foundInDir = true;
          const exportEntries = collectExportEntries(manifest["exports"]);
          const exactKeys = new Set(exportEntries.filter((e) => !e.key.includes("*")).map((e) => e.key));
          const wildcards = exportEntries
            .filter((e) => e.key.includes("*"))
            .sort((a, b) => wildcardSpecificity(b.key) - wildcardSpecificity(a.key));
          for (const entry of exportEntries) {
            if (entry.key.includes("*") || entry.targets === null) {
              continue;
            }
            for (const target of entry.targets) {
              const matched = matchSingle(pkgDir, target);
              if (matched !== undefined) {
                entries.add(matched);
              }
            }
          }
          for (let wi = 0; wi < wildcards.length; wi += 1) {
            const entry = wildcards[wi] as ExportEntry;
            if (entry.targets === null) {
              continue;
            }
            const star = entry.key.indexOf("*");
            const keyPrefix = entry.key.slice(0, star);
            const keySuffix = entry.key.slice(star + 1);
            const moreSpecific = wildcards.slice(0, wi);
            for (const target of entry.targets) {
              if (!target.includes("*")) {
                const matched = matchSingle(pkgDir, target);
                if (matched !== undefined) {
                  entries.add(matched);
                }
                continue;
              }
              for (const [captured, matched] of matchWildcard(pkgDir, target)) {
                const subpath = `${keyPrefix}${captured}${keySuffix}`;
                if (exactKeys.has(subpath) || moreSpecific.some((other) => matchesExportPattern(other.key, subpath))) {
                  continue;
                }
                entries.add(matched);
              }
            }
          }
        } else {
          for (const field of ["source", "module", "main"] as const) {
            if (typeof manifest[field] === "string") {
              const matched = matchSingle(pkgDir, manifest[field] as string);
              if (matched !== undefined) {
                entries.add(matched);
                foundInDir = true;
              }
            }
          }
        }
      } catch {
        // Ignore unreadable package.json here; readDependencies handles strict manifest checks.
      }
    }
    if (!foundInDir) {
      const prefix = path.relative(root, pkgDir).split(path.sep).join("/");
      const basePrefix = prefix === "" ? "" : `${prefix}/`;
      for (const base of [`${basePrefix}src/index`, `${basePrefix}index`]) {
        for (const ext of ENTRY_EXTENSIONS) {
          if (relSet.has(`${base}${ext}`)) {
            entries.add(`${base}${ext}`);
            foundInDir = true;
            break;
          }
        }
        if (foundInDir) {
          break;
        }
      }
    }
  }
  return entries;
}

interface ExportEntry {
  readonly key: string;
  readonly targets: readonly string[] | null;
}

function collectExportEntries(value: unknown): ExportEntry[] {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length > 0 && keys.every((key) => key.startsWith("."))) {
      return Object.entries(value).map(([key, target]) => {
        if (target === null) {
          return { key, targets: null };
        }
        const targets: string[] = [];
        collectExportStrings(target, targets);
        return { key, targets: targets.length > 0 ? targets : null };
      });
    }
  }
  const targets: string[] = [];
  collectExportStrings(value, targets);
  return [{ key: ".", targets: targets.length > 0 ? targets : null }];
}

function wildcardSpecificity(pattern: string): number {
  const star = pattern.indexOf("*");
  return star * 1000 + (pattern.length - star - 1);
}

function matchesExportPattern(pattern: string, subpath: string): boolean {
  const star = pattern.indexOf("*");
  if (star === -1) {
    return pattern === subpath;
  }
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  return subpath.length > prefix.length + suffix.length && subpath.startsWith(prefix) && subpath.endsWith(suffix);
}

function collectExportStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const entry of value) {
      collectExportStrings(entry, out);
    }
  } else if (typeof value === "object" && value !== null) {
    for (const entry of Object.values(value)) {
      collectExportStrings(entry, out);
    }
  }
}

/**
 * Gives each declaration the relation `assignable-to` to each type that it extends or
 * implements, directly or through other declarations of the project: when `Order extends
 * Entity` and `Entity implements Saved`, `Order` is assignable to both.
 */
function addAssignable(declarations: Declaration[]): void {
  const byPath = new Map(declarations.map((declaration) => [declaration.path.join("\0"), declaration]));
  const supertypes = (declaration: Declaration): Path[] =>
    declaration.relations.filter((tie) => tie.relation === "extends" || tie.relation === "implements").map((tie) => tie.target);
  for (const [index, declaration] of declarations.entries()) {
    const found: Path[] = [];
    const seen = new Set<string>([declaration.path.join("\0")]);
    const pending = supertypes(declaration);
    while (pending.length > 0) {
      const target = pending.shift() as Path;
      const key = target.join("\0");
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      found.push(target);
      const next = byPath.get(key);
      if (next !== undefined) {
        pending.push(...supertypes(next));
      }
    }
    if (found.length > 0) {
      declarations[index] = { ...declaration, relations: [...declaration.relations, ...found.map((target) => ({ relation: "assignable-to", target }))] };
    }
  }
}

/**
 * After each use of a member of an interface or of a class: a candidate use of the same
 * member of each class of another file that is assignable to it.
 */
function addImplementations(facts: Fact[], declarations: readonly Declaration[]): void {
  const key = (target: Path): string => target.join("\0");
  // The classes that are assignable to a declaration, by its path.
  const below = new Map<string, Declaration[]>();
  for (const declaration of declarations) {
    if (declaration.kind !== "class") {
      continue;
    }
    for (const tie of declaration.relations) {
      if (tie.relation === "assignable-to") {
        const targetKey = key(tie.target);
        let list = below.get(targetKey);
        if (list === undefined) {
          list = [];
          below.set(targetKey, list);
        }
        list.push(declaration);
      }
    }
  }
  if (below.size === 0) {
    return;
  }
  const all = facts.splice(0);
  for (const fact of all) {
    facts.push(fact);
    if (fact.what.type !== "reference" || fact.what.kind !== MEMBER_KIND) {
      continue;
    }
    const target = fact.what.target;
    const member = target[target.length - 1] as string;
    for (const implementer of below.get(key(target.slice(0, -1))) ?? []) {
      if (key(implementer.unit) === key(fact.unit)) {
        continue;
      }
      facts.push({
        ...fact,
        note: `may be called through ${[...target.slice(-2)].map((segment) => segment.replace(/^#/, "")).join(".")}`,
        what: { type: "reference", target: [...implementer.path, member], aliases: [], kind: MEMBER_KIND, certainty: "candidate" },
      });
    }
  }
}

/** The number of lines of a text. A line break at the end of the text starts no line. */
function countLines(text: string): number {
  if (text === "") {
    return 0;
  }
  let lines = 1;
  for (let index = text.indexOf("\n"); index !== -1 && index < text.length - 1; index = text.indexOf("\n", index + 1)) {
    lines += 1;
  }
  return lines;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

class UnitLookup {
  readonly root: string;
  private readonly units: readonly KnownUnit[];
  private readonly byFile = new Map<string, KnownUnit>();

  constructor(root: string, units: readonly KnownUnit[]) {
    this.root = root;
    this.units = units;
    for (const unit of units) {
      this.byFile.set(unit.file, unit);
      // The compiler names files by a canonical path, which is lower case on file systems
      // that ignore case.
      this.byFile.set(unit.file.toLowerCase(), unit);
    }
  }

  unit(file: string | undefined): KnownUnit | undefined {
    return file === undefined ? undefined : (this.byFile.get(file) ?? this.byFile.get(file.toLowerCase()));
  }

  /** The units whose file, as an absolute name with `/`, the test accepts, in the order of their paths. */
  matching(test: RegExp): KnownUnit[] {
    const found: KnownUnit[] = [];
    for (const unit of this.units) {
      if (test.test(unit.file.split(path.sep).join("/"))) {
        found.push(unit);
      }
    }
    return found;
  }
}

/**
 * The facts of one file, all names that the file exports, also through `export *`, and the
 * items that it declares.
 */
function factsOfFile(
  unit: Unit,
  sourceFile: SourceFile,
  lookup: UnitLookup,
  resolveMembers: boolean,
  resolveUses: boolean,
  fileTags: readonly string[],
  isEntry: boolean,
  outside: OutsideModules,
): { facts: Fact[]; exportNames: string[]; declarations: Declaration[]; exportedTargets: Path[]; exportedDefaultUnits: Path[] } {
  const project = unit.project;
  const file = unit.path.join("/");
  // A TypeScript file is read without a visit of the nodes that cannot name a module.
  const prune = /\.[cm]?tsx?$/.test(unit.file);
  const uses = collectModuleUses(sourceFile, prune);
  const bindingsByName = new Map<string, { readonly use: ModuleUse; readonly binding: NonNullable<ModuleUse["namespace"]>; readonly useIndex: number }[]>();
  uses.forEach((use, useIndex) => {
    if (use.namespace !== undefined) {
      let list = bindingsByName.get(use.namespace.local);
      if (list === undefined) {
        list = [];
        bindingsByName.set(use.namespace.local, list);
      }
      list.push({ use, binding: use.namespace, useIndex });
    }
  });
  const members = collectMemberUses(sourceFile, new Set(bindingsByName.keys()), prune);

  // One round trip to the compiler for every node of this file that needs a symbol.
  const nodes: Node[] = [];
  const ask = (node: Node): number => nodes.push(node) - 1;
  const own = ask(sourceFile);
  const asked = uses.map((use) => ({
    specifier: ask(use.specifierNode),
    require: use.requireNode !== undefined ? ask(use.requireNode) : undefined,
    names: use.names.map((name) => ask(name.node)),
    namespace: use.namespace !== undefined ? ask(use.namespace.node) : undefined,
    constants: (use.constants ?? []).map((constant) => ({ use: ask(constant.use), declaration: ask(constant.declaration) })),
  }));
  const askedMembers = members.map((member) => ({
    object: ask(member.object),
    member: ask(member.member),
    alias: member.alias !== undefined ? { declaration: ask(member.alias.declaration), of: ask(member.alias.of) } : undefined,
  }));
  const accesses = resolveMembers ? collectAccesses(sourceFile) : [];
  const askedAccesses = accesses.map(ask);
  const globals = collectGlobalUses(sourceFile);
  const askedGlobals = globals.map((use) => ({ name: use.shorthand !== undefined ? undefined : ask(use.node), through: use.through !== undefined ? ask(use.through) : undefined }));
  const markers = collectMarkers(sourceFile, prune);
  const askedMarkers = markers.map((use) => (use.object !== undefined ? ask(use.object) : undefined));
  const declared = collectDeclarations(sourceFile);
  // The compiler says whether the file exports an item. A member has its visibility in its syntax.
  const askedDeclared = declared.map((item) => ({ at: item.member === undefined ? ask(item.at) : undefined, ties: item.ties.map((tie) => ask(tie.from?.specifier ?? tie.node)) }));
  const pathOf = (item: (typeof declared)[number]): Path => [...unit.path, ...(item.member !== undefined ? [exportSegment(item.member.owner)] : []), exportSegment(item.name)];
  const sites = resolveUses ? collectNameSites(sourceFile, uses, prune) : [];
  const askedSites = sites.map((site) => (site.shorthand === undefined ? ask(site.node) : undefined));
  // The innermost item around a position: a member comes after its class, and is inside it.
  let declaredSpans: { readonly start: number; readonly end: number; readonly path: Path }[] | undefined;
  const itemAt = (position: number): Path | undefined => {
    declaredSpans ??= declared.map((item) => ({ start: item.whole.getStart(sourceFile), end: item.whole.end, path: pathOf(item) }));
    const around = declaredSpans.findLast((span) => span.start <= position && position < span.end);
    return around?.path;
  };
  const symbols = project.symbolsAt(nodes);
  const symbol = (index: number | undefined): TsSymbol | undefined => (index === undefined ? undefined : symbols[index]);

  const facts: Fact[] = [];
  // What a fact at a node has, except what it is.
  const placed = (node: Node, note: string | undefined): Omit<Fact, "what"> => {
    const start = node.getStart(sourceFile);
    const position = sourceFile.getLineAndCharacterOfPosition(start);
    const item = resolveUses ? itemAt(start) : undefined;
    return {
      unit: unit.path,
      ...(item !== undefined ? { item } : {}),
      file,
      line: position.line + 1,
      column: position.character + 1,
      tags: [...fileTags],
      ...(note !== undefined ? { note } : {}),
    };
  };
  const add = (node: Node, kind: Kind, target: Path, aliases: Path[], note: string | undefined, certainty: "exact" | "candidate" = "exact"): void => {
    facts.push({
      ...placed(node, note),
      what: {
        type: "reference",
        target,
        aliases: aliases.filter((alias, index) => !samePath(alias, target) && aliases.findIndex((other) => samePath(other, alias)) === index),
        kind,
        certainty,
      },
    });
  };
  const mark = (node: Node, marker: (typeof MARKERS)[number], note: string | undefined): void => {
    facts.push({ ...placed(node, note), what: { type: "marker", marker } });
  };

  // A global of the host: declared, but in no file of the project and not in the ECMAScript library.
  globals.forEach((use, index) => {
    const indexes = askedGlobals[index] as (typeof askedGlobals)[number];
    if (indexes.through !== undefined && isDeclaredInProject(symbol(indexes.through), project, lookup)) {
      return;
    }
    const found = use.shorthand !== undefined ? project.shorthandValueAt(use.shorthand) : symbol(indexes.name);
    const files = found === undefined ? [] : project.filesOf(found);
    if (files.length === 0 || files.some((file) => lookup.unit(file) !== undefined || isLanguageLibrary(file))) {
      return;
    }
    const target = [globalSegment(use.name), ...(use.member !== undefined ? [exportSegment(use.member)] : [])];
    add(use.at, GLOBAL_KIND, target, [], undefined);
  });

  // `console` is a marker when the compiler finds no declaration of it in the project.
  markers.forEach((use, index) => {
    const asked = askedMarkers[index];
    if (asked !== undefined && isDeclaredInProject(symbol(asked), project, lookup)) {
      return;
    }
    mark(use.at, use.marker, undefined);
  });

  const resolved = new Map<ModuleUse, ResolvedModule>();
  // The paths of each imported name, by its symbol, for the relations of the declarations.
  const imported = new Map<unknown, { readonly symbol: TsSymbol; readonly paths: Path[]; readonly kind: Kind; readonly note: string | undefined }>();
  const recordImport = (entry: { readonly symbol: TsSymbol; readonly paths: Path[]; readonly kind: Kind; readonly note: string | undefined }): void => {
    const key = project.symbolKey(entry.symbol);
    if (!imported.has(key)) {
      imported.set(key, entry);
    }
  };
  uses.forEach((use, index) => {
    const indexes = asked[index] as (typeof asked)[number];
    // A `require` that is declared in the project is a local function, not Node's.
    if (use.requireNode !== undefined && isDeclaredInProject(symbol(indexes.require), project, lookup)) {
      return;
    }
    // A constant has the value that was read only when its name is the variable that was read.
    const proved = indexes.constants.every((constant) => {
      const [used, declared] = [symbol(constant.use), symbol(constant.declaration)];
      return used !== undefined && declared !== undefined && project.same(used, declared);
    });
    const computed = proved ? use.computed : "unknown";
    if (computed === "unknown" || computed === "pattern") {
      // The code computes the specifier. What is known of it names the files that it can be.
      mark(use.at, "computed-import", computed === "pattern" ? use.specifier : undefined);
      if (computed === "pattern") {
        const note = `the specifier is computed: ${use.specifier}`;
        for (const target of patternTargets(use.specifier, unit, lookup, false)) {
          add(use.at, use.kind, target, [], note, "candidate");
        }
      }
      return;
    }
    if (computed === "glob") {
      for (const target of patternTargets(use.specifier, unit, lookup, true)) {
        add(use.at, use.kind, target, [], `matches ${use.specifier}`);
      }
      return;
    }
    // The compiler knows the module of a specifier that is one string in the place.
    const moduleSymbol = computed === undefined ? symbol(indexes.specifier) : undefined;
    const known = declaredFile(moduleSymbol, project);
    const module = resolveModule(use.specifier, unit, known, lookup, use.asset === true);
    resolved.set(use, module);
    if (moduleSymbol !== undefined) {
      outside.see(module.base, moduleSymbol, project);
    }
    // The compiler resolves a specifier that is one string. For another one, and for the file
    // of `new URL(..)`, which need not be a module, nothing says that it leads nowhere.
    if (module.note === NOT_RESOLVED && computed === undefined && use.asset !== true) {
      mark(use.specifierNode, "unresolved-import", use.specifier);
    }
    const bound = use.namespace === undefined ? undefined : symbol(indexes.namespace);
    if (use.namespace !== undefined && bound !== undefined) {
      // A use of the name of a namespace import as a value is a use of the module.
      recordImport({ symbol: bound, paths: [module.base, ...(module.fileBase !== undefined ? [module.fileBase] : [])], kind: use.namespace.kind, note: module.note });
    }
    if (use.whole) {
      const note = computed === "constant" && module.note === NOT_RESOLVED ? undefined : module.note;
      add(use.at, use.kind, module.base, module.fileBase !== undefined ? [module.fileBase] : [], note);
    }
    const targetIsStyle = isStyleFile(module.base[module.base.length - 1] ?? "");
    use.names.forEach((name, nameIndex) => {
      const target = [...module.base, exportSegment(name.exported)];
      const aliases: Path[] = module.fileBase !== undefined ? [[...module.fileBase, exportSegment(name.exported)]] : [];
      const from = name.specifier === true ? { module: symbol(indexes.specifier), name: name.exported } : undefined;
      const nameSymbol = symbol(indexes.names[nameIndex]);
      if (!targetIsStyle) {
        aliases.push(...declarations(nameSymbol, project, lookup, false, from));
      }
      add(name.node, name.kind, target, aliases, module.note);
      if (nameSymbol !== undefined) {
        recordImport({ symbol: nameSymbol, paths: [target, ...aliases], kind: name.kind, note: module.note });
      }
    });
  });

  // A use of a name that an import binds is an import of what the name stands for.
  sites.forEach((site, index) => {
    const used = site.shorthand !== undefined ? project.shorthandValueAt(site.shorthand) : symbol(askedSites[index]);
    const entry = used === undefined ? undefined : imported.get(project.symbolKey(used));
    const [target, ...aliases] = entry?.paths ?? [];
    if (entry !== undefined && target !== undefined) {
      add(site.node, entry.kind, target, aliases, entry.note);
    }
  });

  // `object.name`, where the name is a member of a class, an interface or an enum that
  // another file of the project declares.
  accesses.forEach((name, index) => {
    const member = symbol(askedAccesses[index]);
    const owner = member === undefined ? undefined : project.ownerOf(member);
    const declaredIn = owner === undefined ? undefined : lookup.unit(declaredFile(owner, project));
    if (member === undefined || owner === undefined || declaredIn === undefined || declaredIn === unit) {
      return;
    }
    add(name, MEMBER_KIND, [...declaredIn.path, exportSegment(owner.name), exportSegment(member.name)], [], undefined);
  });

  // `ns.member`, where `ns` is bound to a module by `import * as ns` or by `require`.
  members.forEach((member, index) => {
    const indexes = askedMembers[index] as (typeof askedMembers)[number];
    let objectSymbol = symbol(indexes.object);
    if (indexes.alias !== undefined) {
      // The object is a `const` whose value is the binding: it must be that `const`.
      const declared = symbol(indexes.alias.declaration);
      const same = objectSymbol !== undefined && declared !== undefined && project.same(objectSymbol, declared);
      objectSymbol = same ? symbol(indexes.alias.of) : undefined;
    }
    const owner = bindingsByName.get(member.objectName)?.find(({ useIndex, binding }) => {
      const bindingSymbol = symbol(asked[useIndex]?.namespace);
      return binding.local === member.objectName && objectSymbol !== undefined && bindingSymbol !== undefined && project.same(bindingSymbol, objectSymbol);
    });
    const module = owner !== undefined ? resolved.get(owner.use) : undefined;
    if (owner === undefined || module === undefined) {
      return;
    }
    const target = [...module.base, exportSegment(member.memberName)];
    const aliases: Path[] = module.fileBase !== undefined ? [[...module.fileBase, exportSegment(member.memberName)]] : [];
    const memberSymbol = symbol(indexes.member);
    aliases.push(...declarations(memberSymbol, project, lookup, memberSymbol !== undefined));
    add(member.member, owner.binding.kind, target, aliases, module.note);
  });

  const module = symbol(own);
  const exports = module === undefined ? new Map<string, TsSymbol>() : project.exportsOf(module);
  // What the exports of the file stand for, asked only when a declaration has no `export`.
  let exported: Set<unknown> | undefined;
  const isExported = (own: TsSymbol | undefined): boolean => {
    if (own === undefined || exports.size === 0) {
      return false;
    }
    if (exported === undefined) {
      exported = new Set();
      for (const entry of exports.values()) {
        exported.add(project.symbolKey(entry));
        const aliased = project.immediateAlias(entry);
        if (aliased !== undefined) {
          exported.add(project.symbolKey(aliased));
        }
      }
    }
    return exported.has(project.symbolKey(own));
  };
  const items = declared.map((item, index): Declaration => {
    const indexes = askedDeclared[index] as (typeof askedDeclared)[number];
    const relations: Relation[] = [];
    item.ties.forEach((tie, tieIndex) => {
      const asked = symbol(indexes.ties[tieIndex]);
      // `import("./port").Port`: the symbol is that of the module, which has the export.
      const tied = tie.from === undefined || asked === undefined ? asked : project.exportsOf(asked).get(tie.from.name);
      // A type parameter is no type of its own: `T` in `first<T>(items: T[]): T`.
      if (tied !== undefined && project.isTypeParameter(tied)) {
        return;
      }
      const entry = tied === undefined ? undefined : imported.get(project.symbolKey(tied));
      const paths = entry !== undefined ? entry.paths : declarations(tied, project, lookup, true);
      for (const target of paths) {
        if (!relations.some((known) => known.relation === tie.relation && samePath(known.target, target))) {
          relations.push({ relation: tie.relation, target });
        }
      }
    });
    const position = sourceFile.getLineAndCharacterOfPosition(item.at.getStart(sourceFile));
    return {
      path: pathOf(item),
      name: item.name,
      unit: unit.path,
      file,
      line: position.line + 1,
      column: position.character + 1,
      endLine: sourceFile.getLineAndCharacterOfPosition(item.whole.end).line + 1,
      tags: [...fileTags],
      kind: item.kind,
      visibility: item.member?.visibility ?? (item.exported || isExported(symbol(indexes.at)) ? "exported" : "local"),
      relations,
      modifiers: [...item.modifiers],
    };
  });
  const exportedTargets: Path[] = [];
  const exportedDefaultUnits: Path[] = [];
  if (isEntry) {
    for (const [, entry] of exports) {
      const places = declarations(entry, project, lookup, true);
      exportedTargets.push(...places);
      let resolved: TsSymbol | undefined = entry;
      for (let hop = 0; hop < 16 && resolved !== undefined; hop += 1) {
        const next = project.immediateAlias(resolved);
        if (next === undefined) {
          break;
        }
        resolved = next;
      }
      if (resolved?.name === "default") {
        const declUnit = lookup.unit(declaredFile(resolved, project));
        if (declUnit !== undefined) {
          exportedDefaultUnits.push(declUnit.path);
        }
      }
    }
  }
  return { facts, exportNames: [...exports.keys()], declarations: items, exportedTargets, exportedDefaultUnits };
}

function samePath(a: Path, b: Path): boolean {
  return a.length === b.length && a.every((segment, index) => segment === b[index]);
}

function declaredFile(symbol: TsSymbol | undefined, project: CompilerProject): string | undefined {
  return symbol === undefined ? undefined : project.filesOf(symbol)[0];
}

/** Whether a file is a part of the ECMAScript library of the compiler: `lib.es5.d.ts`, `lib.es2015.promise.d.ts`. */
function isLanguageLibrary(file: string): boolean {
  return /^lib\.(es\d|esnext|decorators)/.test(path.basename(file));
}

function isDeclaredInProject(symbol: TsSymbol | undefined, project: CompilerProject, lookup: UnitLookup): boolean {
  return symbol !== undefined && project.filesOf(symbol).some((file) => lookup.unit(file) !== undefined);
}

/**
 * The places that a name leads to through re-exports, nearest first. Each place is a file
 * of the project and the name it has there.
 */
function declarations(
  symbol: TsSymbol | undefined,
  project: CompilerProject,
  lookup: UnitLookup,
  includeFirst = false,
  from?: ExportOfModule,
): Path[] {
  const places: Path[] = [];
  let current = symbol;
  for (let hop = 0; hop < 16 && current !== undefined; hop += 1) {
    if (hop > 0 || includeFirst) {
      const unit = lookup.unit(declaredFile(current, project));
      if (unit !== undefined) {
        places.push([...unit.path, exportSegment(current.name)]);
      }
    }
    current = hop === 0 && from !== undefined ? firstStep(current, from, project) : project.immediateAlias(current);
  }
  return places;
}

/** The module that a name of an import or a re-export is taken from, and the name it has there. */
interface ExportOfModule {
  readonly module: TsSymbol | undefined;
  readonly name: string;
}

/**
 * One step from the name of an import or a re-export to the export that it stands for.
 *
 * The compiler can answer this for each name, but with the native compiler each answer is a
 * round trip to another process, and a project has many more imported names than modules.
 * So the answer is read from the exports of the module, which one round trip gives for all
 * names. The compiler finds the export in the same table. The name `default` is the
 * exception and is left to the compiler: it can stand for the module as a whole.
 */
function firstStep(symbol: TsSymbol, from: ExportOfModule, project: CompilerProject): TsSymbol | undefined {
  const found = from.module === undefined || from.name === "default" ? undefined : project.exportsOf(from.module).get(from.name);
  if (found === undefined) {
    return project.immediateAlias(symbol);
  }
  if (checks.aliases) {
    const asked = project.immediateAlias(symbol);
    if (asked === undefined || !project.same(asked, found)) {
      throw new Error(`archrules: the export \`${from.name}\` of a module is not what the compiler gives for an import of it`);
    }
  }
  return found;
}

/** The note of an import that leads to no file. */
const NOT_RESOLVED = "not resolved";

interface ResolvedModule {
  /** The path of the module as the rules see it: a file of the project, or a package. */
  readonly base: Path;
  /** For a package whose source is a file of the project: that file. */
  readonly fileBase?: Path;
  readonly note?: string;
}

function isRelative(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..";
}

/**
 * The paths that a specifier with parts that are not known can be: the files of the project
 * that it matches, or the package that it names. With `glob`, the pattern is a glob of
 * `import.meta.glob`: `*` stays in one directory and `**` does not. Otherwise each `*` is a
 * part that the code computes, of any text.
 */
function patternTargets(pattern: string, from: Unit, lookup: UnitLookup, glob: boolean): Path[] {
  if (isRelative(pattern) || path.isAbsolute(pattern)) {
    const start = path.resolve(path.dirname(from.file), pattern).split(path.sep).join("/");
    const literal = (text: string): string => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    const body = glob
      ? start
          .split(/(\*\*\/|\*\*|\*)/)
          .map((part) => (part === "**/" ? "(.*/)?" : part === "**" ? ".*" : part === "*" ? "[^/]*" : literal(part)))
          .join("")
      : start.split("*").map(literal).join(".*");
    // A computed specifier can leave out the extension, or name a directory with an index file.
    const endings = glob ? "" : `(/index)?(${EXTENSIONS.map(literal).join("|")})?`;
    return lookup
      .matching(new RegExp(`^${body}${endings}$`))
      .filter((unit) => unit !== from)
      .map((unit) => unit.path);
  }
  // Of a package, the name must be known: `pkg/${name}`, not `${name}/sub`.
  const parts = pattern.split("/");
  const nameLength = pattern.startsWith("@") ? 2 : 1;
  const name = parts.slice(0, nameLength).join("/");
  const baseUrl = from.project.options["baseUrl"];
  const aliased =
    pattern.startsWith("#") ||
    matchesPaths(name, from.project.options["paths"]) ||
    matchesPaths(pattern, from.project.options["paths"]) ||
    // With `baseUrl`, the name of a directory below it is no package.
    (typeof baseUrl === "string" && existsSync(path.resolve(baseUrl, name)));
  if (glob || aliased || parts.length <= nameLength || name.includes("*") || name === "") {
    return [];
  }
  return [isBuiltin(name) ? [nodeSegment(name.replace(/^node:/, ""))] : [packageSegment(name)]];
}

function resolveModule(specifier: string, from: Unit, resolvedFile: string | undefined, lookup: UnitLookup, asset = false): ResolvedModule {
  let target = lookup.unit(resolvedFile);
  const relative = isRelative(specifier);
  const bare = specifier.replace(/[?#].*$/, "");
  // An ambient `declare module "*.css"` in a `.d.ts` file resolves to that `.d.ts` file
  // rather than the stylesheet on disk. When stylesheets are loaded, prefer the stylesheet unit.
  if (isStyleFile(bare) && (resolvedFile === undefined || resolvedFile.endsWith(".d.ts"))) {
    if (relative || path.isAbsolute(specifier)) {
      const styleHit = lookup.unit(path.resolve(path.dirname(from.file), bare));
      if (styleHit !== undefined) {
        return { base: styleHit.path };
      }
    } else if (matchesPaths(specifier, from.project.options["paths"])) {
      const styleHit = resolvePathsUnit(specifier, from, lookup);
      if (styleHit !== undefined) {
        return { base: styleHit.path };
      }
    }
  }

  if (relative || path.isAbsolute(specifier)) {
    if (target !== undefined) {
      return { base: target.path };
    }
    // The compiler does not resolve `require("./x")` in a TypeScript file. The file system
    // answers for relative paths.
    const start = path.resolve(path.dirname(from.file), specifier);
    // The file of `new URL(..)` is named in full.
    target = lookup.unit(asset ? start : probe(start)) ?? lookup.unit(probe(start));
    if (target === undefined && specifier.includes("?")) {
      target = lookup.unit(path.resolve(path.dirname(from.file), specifier.replace(/[?#].*$/, "")));
    }
    if (target !== undefined) {
      return { base: target.path };
    }
    const outside = path.relative(lookup.root, resolvedFile ?? start).split(path.sep);
    // A file of `new URL(..)` that is there is found, also when it is no module.
    const found = resolvedFile !== undefined || (asset && existsSync(start));
    return found ? { base: outside } : { base: outside, note: NOT_RESOLVED };
  }

  if (isBuiltin(specifier)) {
    const [name, ...rest] = specifier.replace(/^node:/, "").split("/") as [string, ...string[]];
    return { base: [nodeSegment(name), ...rest] };
  }

  // `#name` is an entry of `imports` in package.json; a `paths` pattern is an alias of the
  // project; a name that TypeScript 6 finds below `baseUrl` is a path. All lead to files,
  // not packages.
  if (specifier.startsWith("#") || matchesPaths(specifier, from.project.options["paths"]) || isBelowBaseUrl(specifier, resolvedFile, from)) {
    if (target !== undefined) {
      return { base: target.path };
    }
    const aliased = resolvePathsUnit(specifier, from, lookup);
    if (aliased !== undefined) {
      return { base: aliased.path };
    }
    return resolvedFile !== undefined
      ? { base: path.relative(lookup.root, resolvedFile).split(path.sep) }
      : { base: specifier.split("/"), note: NOT_RESOLVED };
  }

  const parts = specifier.split("/");
  const nameLength = specifier.startsWith("@") ? 2 : 1;
  const base = [packageSegment(parts.slice(0, nameLength).join("/")), ...parts.slice(nameLength)];
  // A package of the same workspace can resolve to a source file of the project.
  return target !== undefined ? { base, fileBase: target.path } : { base };
}

/** True when the compiler found the specifier as a path from the `baseUrl` of the project. */
function isBelowBaseUrl(specifier: string, resolvedFile: string | undefined, from: Unit): boolean {
  const baseUrl = from.project.options["baseUrl"];
  if (typeof baseUrl !== "string" || resolvedFile === undefined) {
    return false;
  }
  const named = path.resolve(baseUrl, specifier);
  return resolvedFile === named || resolvedFile.startsWith(`${named}.`) || resolvedFile.startsWith(named + path.sep);
}

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const SOURCE_OF_OUTPUT: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/** Finds the file of a relative specifier the way TypeScript names files. */
function probe(start: string): string | undefined {
  const candidates = [start];
  const extension = path.extname(start);
  for (const source of SOURCE_OF_OUTPUT[extension] ?? []) {
    candidates.push(start.slice(0, -extension.length) + source);
  }
  for (const added of EXTENSIONS) {
    candidates.push(start + added);
  }
  for (const added of EXTENSIONS) {
    candidates.push(path.join(start, `index${added}`));
  }
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
}

function matchesPaths(specifier: string, paths: unknown): boolean {
  if (typeof paths !== "object" || paths === null) {
    return false;
  }
  return Object.keys(paths).some((pattern) => {
    const star = pattern.indexOf("*");
    if (star === -1) {
      return pattern === specifier;
    }
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    return specifier.length >= prefix.length + suffix.length && specifier.startsWith(prefix) && specifier.endsWith(suffix);
  });
}

/** Resolves a tsconfig `paths` alias directly to a known unit (such as a stylesheet) when the compiler did not resolve it. */
function resolvePathsUnit(specifier: string, from: Unit, lookup: UnitLookup): KnownUnit | undefined {
  const paths = from.project.options["paths"];
  if (typeof paths !== "object" || paths === null) {
    return undefined;
  }
  const clean = specifier.replace(/[?#].*$/, "");
  const configDir = path.dirname(from.project.configFile);
  const pathsBase = from.project.options["pathsBasePath"];
  const baseUrl = from.project.options["baseUrl"];
  const baseDir =
    typeof pathsBase === "string" ? pathsBase : typeof baseUrl === "string" ? path.resolve(configDir, baseUrl) : configDir;
  for (const [pattern, rawTargets] of Object.entries(paths)) {
    if (!Array.isArray(rawTargets)) {
      continue;
    }
    const star = pattern.indexOf("*");
    let matched: string | undefined;
    if (star === -1) {
      if (pattern === clean) {
        matched = "";
      }
    } else {
      const prefix = pattern.slice(0, star);
      const suffix = pattern.slice(star + 1);
      if (clean.length >= prefix.length + suffix.length && clean.startsWith(prefix) && clean.endsWith(suffix)) {
        matched = clean.slice(prefix.length, clean.length - suffix.length);
      }
    }
    if (matched === undefined) {
      continue;
    }
    for (const rawTarget of rawTargets) {
      if (typeof rawTarget !== "string") {
        continue;
      }
      const mapped = rawTarget.includes("*") ? rawTarget.replace("*", matched) : rawTarget;
      const candidate = path.resolve(baseDir, mapped);
      const hit = lookup.unit(candidate) ?? probeStyleUnit(candidate, "", lookup);
      if (hit !== undefined) {
        return hit;
      }
    }
  }
  return undefined;
}
