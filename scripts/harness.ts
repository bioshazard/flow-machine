#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { sqliteRegistry } from "../lib/runshape/sqlite/index.ts";
import { read } from "./prompts.ts";

const usage = `bun scripts/harness.ts publish CATALOG.sqlite HARNESS.json [SOURCE]
bun scripts/harness.ts show CATALOG.sqlite ID`;

export function inspectHarness(catalog: string, id: string) {
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error("Expected a sha256: harness ID.");
  using db = new Database(catalog, { readonly: true });
  const registry = sqliteRegistry(db);
  return { id, harness: registry.loadHarness(id), sources: registry.provenance(id) };
}

function main(args: string[]) {
  const [command, catalog, target, source = target] = args;
  if (!catalog || !target) throw new Error(usage);
  if (command === "publish" && args.length <= 4) {
    const harness = JSON.parse(read(target));
    using db = new Database(catalog);
    return sqliteRegistry(db).publishHarness(harness, source);
  }
  if (command === "show" && args.length === 3) {
    return JSON.stringify(inspectHarness(catalog, target), null, 2);
  }
  throw new Error(usage);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
    console.log(args.includes("--help") ? usage : main(args));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
