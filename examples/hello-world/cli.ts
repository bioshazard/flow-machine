#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { createActor, toPromise } from "xstate";
import { createCodex } from "../../lib/index.ts";
import { helloWorld } from "./machine.ts";

async function main() {
  const { values, positionals } = parseArgs({
    options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    allowPositionals: true,
  });
  if (values.help) {
    console.log("Usage: bun examples/hello-world/cli.ts [--json] [prompt]\nDefaults to asking Pi to say hello.");
    return;
  }
  const prompt = positionals.join(" ") || "Reply with exactly the lowercase word hello and nothing else.";
  const machine = helloWorld(await createCodex());
  const actor = createActor(machine, { input: { prompt, json: !!values.json } });
  const output = await toPromise(actor.start());
  console.log(typeof output === "string" ? output : JSON.stringify(output));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "Pi failed");
  process.exitCode = 1;
});
