/**
 * The process that loads a project for another runtime: see `node.ts`. It reads the request
 * from its input and writes the answer to the file that its argument names.
 */
import { readFileSync, writeFileSync } from "node:fs";

import type { Answer } from "./node.ts";
import { loadHere } from "./project.ts";
import type { LoadOptions } from "./project.ts";

const answerFile = process.argv[2] as string;
let answer: Answer;
try {
  const { inputs, options, track = false } = JSON.parse(readFileSync(0, "utf8")) as {
    inputs: string[];
    options: LoadOptions;
    track?: boolean;
  };
  answer = { ok: true, loaded: loadHere(inputs, options, track) };
} catch (error) {
  answer = { ok: false, message: error instanceof Error ? error.message : String(error) };
}
writeFileSync(answerFile, JSON.stringify(answer));
