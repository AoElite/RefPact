/**
 * Keeps the result of a load in a file, and gives it again while nothing that the load read
 * has changed. A load is slow because the compiler reads and resolves the whole project; the
 * check that nothing changed reads the same files, but does not compile them.
 *
 * A kept result is used again when all of this is as it was:
 *
 * - the key of the load: its inputs, its options and the versions of the programs;
 * - the text of each file that the load read, and whether each path that it asked about is
 *   there;
 * - the names of the files and directories below the directories of the project, outside
 *   `node_modules` and `.git`, so that a new file is seen;
 * - the names of the installed packages and the text of the lockfiles, in those directories
 *   and above them, so that a package that is added, removed or changed is seen.
 */
import { createHash } from "node:crypto";
import type { Hash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/** The version of the file format. A file of another version is not read. */
const FORMAT = 1;

/** The files that say which packages are installed. */
const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];

/** What a load gives to be kept. */
export interface Kept<T> {
  /** The result, which must be plain JSON. */
  readonly value: T;
  /** The absolute paths that the load read or asked about. */
  readonly read: readonly string[];
  /** The directories of the project: a file that is added below one of them is seen. */
  readonly trees: readonly string[];
}

/** The first line of a kept file: what says whether the rest is current. */
interface Header {
  readonly format: number;
  readonly read: readonly string[];
  readonly trees: readonly string[];
  /** The state of all of the above when the result was kept. */
  readonly state: string;
}

/**
 * The result of `load`, from the file of `key` in `directory` when it is current, and from
 * `load` otherwise, which is then kept. A file that cannot be read or written is no error:
 * the load runs.
 */
export function kept<T>(directory: string, key: unknown, load: () => Kept<T>): T {
  const file = path.join(directory, `${digest(JSON.stringify([FORMAT, key])).slice(0, 32)}.json`);
  const found = readKept<T>(file, directory);
  if (found !== undefined) {
    return found.value;
  }
  const loaded = load();
  try {
    mkdirSync(directory, { recursive: true });
    const read = [...new Set(loaded.read)].sort();
    const header: Header = { format: FORMAT, read, trees: loaded.trees, state: stateOf(read, loaded.trees, directory) };
    // Another process can keep the same load at the same time. A file is in its place only
    // when it is complete.
    const partial = `${file}.${process.pid}.partial`;
    writeFileSync(partial, `${JSON.stringify(header)}\n${JSON.stringify(loaded.value)}`);
    try {
      renameSync(partial, file);
    } catch (error) {
      rmSync(partial, { force: true });
      throw error;
    }
  } catch {
    // The result is not kept, and the next load runs again.
  }
  return loaded.value;
}

/** The kept result of a file, when the file is there and current. */
function readKept<T>(file: string, directory: string): { value: T } | undefined {
  try {
    const text = readFileSync(file, "utf8");
    const end = text.indexOf("\n");
    const header = JSON.parse(text.slice(0, end)) as Header;
    if (end === -1 || header.format !== FORMAT || header.state !== stateOf(header.read, header.trees, directory)) {
      return undefined;
    }
    return { value: JSON.parse(text.slice(end + 1)) as T };
  } catch {
    return undefined;
  }
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** One value for all that a kept result depends on. It changes when any of it changes. */
function stateOf(read: readonly string[], trees: readonly string[], cache: string): string {
  const hash = createHash("sha256");
  for (const file of read) {
    hash.update(`\u0000path ${file}\u0000`);
    addPath(hash, file);
  }
  const skipped = path.resolve(cache);
  // The directories above the trees: an import also finds the packages that are installed there.
  const above = new Set<string>();
  for (const tree of trees) {
    hash.update(`\u0000tree ${tree}\u0000`);
    addNames(hash, tree, skipped);
    for (let directory = path.resolve(tree); directory !== path.dirname(directory); ) {
      directory = path.dirname(directory);
      above.add(directory);
    }
  }
  for (const directory of [...above].sort()) {
    hash.update(`\u0000above ${directory}\u0000`);
    addPackages(hash, path.join(directory, "node_modules"));
    for (const name of LOCKFILES) {
      addPath(hash, path.join(directory, name));
    }
  }
  return hash.digest("hex");
}

/** The state of one path: the text of a file, the names in a directory, or that it is not there. */
function addPath(hash: Hash, file: string): void {
  try {
    if (statSync(file).isDirectory()) {
      hash.update(`directory ${readdirSync(file).sort().join("\u0000")}`);
    } else {
      hash.update("file ");
      hash.update(readFileSync(file));
    }
  } catch {
    hash.update("none");
  }
}

/**
 * The names of all files and directories below a directory, and the text of the lockfiles.
 * The installed packages of a `node_modules` directory are named, and not their files, which
 * the load names when it reads them. `.git` and the directory of the kept results are left
 * out.
 */
function addNames(hash: Hash, directory: string, skipped: string): void {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    hash.update("none");
    return;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const entryPath = path.join(directory, entry.name);
    if (entry.name === ".git" || entryPath === skipped) {
      continue;
    }
    hash.update(`${entryPath}\u0000`);
    if (entry.name === "node_modules") {
      addPackages(hash, entryPath);
    } else if (entry.isDirectory()) {
      addNames(hash, entryPath, skipped);
    } else if (entry.isSymbolicLink()) {
      hash.update(`-> ${link(entryPath)}\u0000`);
    } else if (LOCKFILES.includes(entry.name)) {
      addPath(hash, entryPath);
    }
  }
}

/**
 * The packages of a `node_modules` directory: their names, and where each leads when it is a
 * link, as the packages that pnpm installs are. The path of such a link has the version.
 */
function addPackages(hash: Hash, modules: string): void {
  const names = (directory: string): string[] => {
    try {
      return readdirSync(directory).sort();
    } catch {
      return [];
    }
  };
  for (const name of names(modules)) {
    const scoped = name.startsWith("@") ? names(path.join(modules, name)).map((inner) => `${name}/${inner}`) : [name];
    for (const packageName of scoped) {
      hash.update(`${packageName} -> ${link(path.join(modules, packageName))}\u0000`);
    }
  }
}

/** Where a link leads, or nothing for what is no link. */
function link(file: string): string {
  try {
    return readlinkSync(file);
  } catch {
    return "";
  }
}
