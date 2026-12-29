#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { createActor, toPromise } from "xstate";
import { createCodex } from "../../lib/index.ts";
import { triage } from "./machine.ts";

async function main() {
  const { values, positionals } = parseArgs({
    options: { help: { type: "boolean", short: "h" } },
    allowPositionals: true,
  });
  const usage = "Usage: bun examples/bug-triage/cli.ts <bug report>";
  if (values.help) {
    console.log(usage);
    return;
  }
  const report = positionals.join(" ");
  if (!report.trim()) throw new Error(usage);
  const machine = triage(await createCodex());
  const actor = createActor(machine, { input: report });
  const result = await toPromise(actor.start());
  console.log(JSON.stringify({ state: actor.getSnapshot().value, ...result }, null, 2));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "Pi failed");
  process.exitCode = 1;
});
