#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { reviewTrace } from "./trace.ts";
import { patchText } from "../reviewer/index.ts";
import { reviewDefinition, runReview } from "./run.ts";

const usage = `bun examples/review/cli.ts definition
bun examples/review/cli.ts run item.json patch.diff [--release composition.json] [--trace review.sqlite]`;

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    release: { type: "string" }, trace: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  const [command, item, patch] = positionals;
  if (values.help || !command) return console.log(usage);
  if (command === "definition" && positionals.length === 1 && values.release === undefined && values.trace === undefined) {
    return console.log(JSON.stringify(reviewDefinition(), null, 2));
  }
  if (command !== "run" || positionals.length !== 3) throw new Error(usage);
  using db = values.trace ? new Database(values.trace, { create: true, strict: true }) : undefined;
  const result = await runReview({
    item: await Bun.file(item).json(), diff: patchText(await readFile(patch)),
  }, {
    composition: values.release === undefined ? undefined : await Bun.file(values.release).json(),
    ...(db && reviewTrace(db)),
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.verdict.decision === "changes_requested") process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 2;
});
