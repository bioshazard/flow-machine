#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { createActor, toPromise } from "xstate";
import { createCodex } from "../../lib/index.ts";
import { openStore, type Store } from "./database.ts";
import { commands, validate } from "./gradient.ts";
import { maintenance } from "./machine.ts";

const usage = `bun examples/granularity-gradient/cli.ts [command] [--dry-run]

  list (default), inspect, ready, get <id>
  add <intent>                   Append a coarse item
  create|revise|refine|reorder <JSON object>
  retire <id>
  maintain [instruction]         Run the Pi planner once

PI_PROJECT selects the backlog (default: default). PI_GRADIENT_DB selects the SQLite file.
--dry-run previews changes without saving them.`;

async function run(store: Store, name: string, input: string, dryRun: boolean) {
  if (name === "maintain") {
    const planner = maintenance(store, () => createCodex(process.env.PI_PLANNER_MODEL || undefined));
    const actor = createActor(planner, { input: { instruction: input, dryRun } });
    const output = await toPromise(actor.start());
    return { state: actor.getSnapshot().value, ...output };
  }
  const snapshot = store.read();
  const before = JSON.stringify(snapshot.items);
  const op = commands(snapshot.items).find(c => c.name === (name === "add" ? "create" : name));
  if (!op) throw new Error(usage);
  const args = name === "add" ? { title: input }
    : name === "get" || name === "retire" ? { id: Number(input) }
    : input ? JSON.parse(input) : {};
  const result = op.execute(args);
  validate(snapshot.items);
  const changed = JSON.stringify(snapshot.items) !== before;
  const revision = changed && !dryRun ? store.commit(snapshot) : snapshot.revision;
  return { revision, ...(dryRun && changed ? { state: "preview" } : {}), result };
}

async function main() {
  const { positionals, values } = parseArgs({
    options: { help: { type: "boolean", short: "h" }, "dry-run": { type: "boolean" } },
    allowPositionals: true,
  });
  if (values.help) return console.log(usage);
  const [name = "list", ...args] = positionals;
  const store = openStore();
  try {
    const result = await run(store, name, args.join(" ").trim(), !!values["dry-run"]);
    console.log(JSON.stringify({ project: store.project, ...result }, null, 2));
  } finally {
    store.close();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "Gradient maintenance failed.");
  process.exitCode = 1;
});
