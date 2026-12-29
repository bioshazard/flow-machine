#!/usr/bin/env bun
import { userInfo } from "node:os";
import { sqliteRegistry } from "../../lib/runshape/sqlite/index.ts";
import { openDatabase } from "../granularity-gradient/database.ts";
import { assertCompatible, factoryDefinition } from "./definition.ts";

const usage = `bun examples/orchestrator/release.ts <command>
  definition [--skill-reader]             Print a factory composition, optionally granting load_skill to the worker
  publish <file>                          Validate and publish a composition JSON file
  show <digest>                           Inspect a pinned release
  history <label>                         Inspect applied label changes
  audit <label>                           Include rejected candidates
  move <label> <revision> <digest> <reason> [evidence.json]
  rollback <label> <revision> <prior-digest> <reason> <evidence.json>

After bootstrap, move needs acceptance of the target. Rollback needs rejection of the current release.`;

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help") return console.log(usage);
  if (command === "definition") {
    if (args.length && (args.length !== 1 || args[0] !== "--skill-reader")) throw new Error(usage);
    return factoryDefinition({}, { skillReader: args.includes("--skill-reader") });
  }
  const [name, revision, id, reason, evidence] = args;
  const db = openDatabase();
  try {
    const registry = sqliteRegistry(db);
    if (command === "publish" && args.length === 1) {
      const composition = await Bun.file(name).json();
      return db.transaction(() => {
        const id = registry.publish(composition, name);
        assertCompatible(registry.load(id));
        return { id };
      }).immediate();
    }
    if (command === "show" && args.length === 1) {
      return { composition: registry.load(name), sources: registry.provenance(name) };
    }
    if ((command === "history" || command === "audit") && args.length === 1) return registry[command](name);
    if ((command === "move" && [4, 5].includes(args.length)) || (command === "rollback" && args.length === 5)) {
      assertCompatible(registry.load(id));
      // Bun can take userInfo().username from the caller's USER environment variable.
      const actor = process.geteuid ? `uid:${process.geteuid()}` : userInfo().username;
      return registry[command](name, Number(revision), id, actor, reason,
        evidence === undefined ? undefined : await Bun.file(evidence).json());
    }
    throw new Error(usage);
  } finally { db.close(); }
}

main().then(data => {
  if (data !== undefined) console.log(JSON.stringify(data, null, 2));
}).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
