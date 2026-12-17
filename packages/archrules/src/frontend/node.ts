/**
 * Runs a load in a process of Node, for a runtime where the compiler cannot run. The client
 * of the native compiler of TypeScript 7 reads the compiler process through a handle that
 * only Node has, so under Bun the load is done by `node` and its result is read here.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** What the process answers: the result as JSON, or why the load failed. */
export type Answer = { readonly ok: true; readonly loaded: unknown } | { readonly ok: false; readonly message: string };

/** The result of the load of `request`, which the process of `node-child` does. */
export function loadInNode(request: unknown, node = "node"): unknown {
  const own = fileURLToPath(import.meta.url);
  // The file beside this one, as source or as built.
  const child = path.join(path.dirname(own), `node-child${path.extname(own)}`);
  const directory = mkdtempSync(path.join(tmpdir(), "archrules-node-"));
  try {
    // The answer can be large, so it comes in a file and not through a pipe.
    const answerFile = path.join(directory, "answer.json");
    const run = spawnSync(node, [child, answerFile], { input: JSON.stringify(request), encoding: "utf8", stdio: ["pipe", "inherit", "pipe"] });
    if (run.error !== undefined) {
      throw new Error(
        `archrules: TypeScript 7 gives its compiler to Node only, so under this runtime the project is loaded by \`node\`, which cannot be started (${run.error.message}). Install Node, or install TypeScript 6.`,
      );
    }
    let answer: Answer;
    try {
      answer = JSON.parse(readFileSync(answerFile, "utf8")) as Answer;
    } catch {
      throw new Error(`archrules: the load in \`node\` gave no answer: ${run.stderr.trim() || `it ended with status ${run.status}`}`);
    }
    if (!answer.ok) {
      throw new Error(answer.message);
    }
    return answer.loaded;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
