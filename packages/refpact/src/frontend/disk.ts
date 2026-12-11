/**
 * The file system as the front end reads it. A load notes each path that it asks about, so
 * that the facts of the load can be kept and used again while those paths are unchanged: see
 * `cache.ts`. The compiler reads the files of the program itself; the load names them.
 */
import * as fs from "node:fs";
import path from "node:path";

/** The paths that the load in progress asked about. `undefined`: no load is in progress. */
let noted: Set<string> | undefined;

/** Runs a load, and gives the paths that it asked the file system about. */
export function noting<T>(run: () => T): { result: T; paths: string[] } {
  const before = noted;
  const paths = new Set<string>();
  noted = paths;
  try {
    return { result: run(), paths: [...paths] };
  } finally {
    noted = before;
  }
}

function note(file: fs.PathLike): void {
  noted?.add(path.resolve(String(file)));
}

export const existsSync: typeof fs.existsSync = (file) => {
  note(file);
  return fs.existsSync(file);
};

export const readFileSync = ((file: fs.PathLike, options?: unknown) => {
  note(file);
  return (fs.readFileSync as (file: fs.PathLike, options?: unknown) => unknown)(file, options);
}) as typeof fs.readFileSync;

export const statSync = ((file: fs.PathLike, options?: unknown) => {
  note(file);
  return (fs.statSync as (file: fs.PathLike, options?: unknown) => unknown)(file, options);
}) as typeof fs.statSync;

export const readdirSync = ((directory: fs.PathLike, options?: unknown) => {
  note(directory);
  return (fs.readdirSync as (directory: fs.PathLike, options?: unknown) => unknown)(directory, options);
}) as typeof fs.readdirSync;

export const realpathSync = ((file: fs.PathLike, options?: unknown) => {
  note(file);
  return (fs.realpathSync as (file: fs.PathLike, options?: unknown) => unknown)(file, options);
}) as typeof fs.realpathSync;
