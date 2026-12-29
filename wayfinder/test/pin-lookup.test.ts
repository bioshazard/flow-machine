import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest } from "../../lib/runshape/core/index.ts";
import { checkpoint } from "../adapters/sqlite.ts";
import { open, pinnedExecutable, projectState } from "../compose.ts";
import { release } from "../release.ts";
import { project } from "./subscriptions.ts";

test("Wayfinder opens its own store even when earlier providers have state for the same project", async () => {
  using p = project();
  const key = digest(realpathSync(p.repo)).slice(7);
  const oldStores = ["wayfinder", "pocock-sdlc"].map(name => join(p.dir, name, key));
  for (const dir of oldStores) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "efforts.sqlite"), "legacy");
  }
  expect(pinnedExecutable(p.repo, "current", p.dir)).toBeUndefined();
  await open({ ...p, id: "current", check: ["true"] }).close();
  expect(existsSync(join(p.dir, "flow-machine", "wayfinder", key, "efforts.sqlite"))).toBe(true);
  for (const dir of oldStores) expect(readFileSync(join(dir, "efforts.sqlite"), "utf8")).toBe("legacy");
});

test("probing an absent effort never creates a project database or initializes Git", () => {
  using p = project();
  const empty = join(p.repo, "..", "empty");
  mkdirSync(empty);
  expect(pinnedExecutable(empty, "unknown", p.dir)).toBeUndefined();
  expect(existsSync(p.dir)).toBe(false);
  expect(readdirSync(empty)).toEqual([]);
});

test("lookup follows the saved graph and dependency lock for the exact project and effort without reopening it", async () => {
  using p = project();
  const nested = join(p.repo, "src");
  mkdirSync(nested);
  await open({ ...p, id: "current", check: ["true"] }).close();
  const state = projectState(p.repo, p.dir).dir;
  const host = release("local", () => []);
  const { artifact, lock } = host.graph;
  const old = { artifact: digest("previous build"), lock: digest("previous dependencies") };
  Object.assign(host.graph, old);
  const saved = checkpoint(state, "previous", host, "workflow", { large: "l", medium: "m", small: "s" }, ["true"])!;
  saved.emit({ type: "run.start", run: "pending", at: 1 });
  saved.close();
  const db = join(state, "efforts.sqlite");
  const before = readFileSync(db);
  expect(pinnedExecutable(nested, "previous", p.dir)).toEqual(old);
  expect(pinnedExecutable(p.repo, "current", p.dir)).toEqual({ artifact, lock });
  expect(pinnedExecutable(nested, "unknown", p.dir)).toBeUndefined();
  expect(readFileSync(db).equals(before)).toBe(true);
});

test("a damaged composition or duplicate process pin cannot select an executable", async () => {
  using p = project();
  await open({ ...p, id: "current", check: ["true"] }).close();
  using db = new Database(join(projectState(p.repo, p.dir).dir, "efforts.sqlite"));
  db.exec("UPDATE runshape_registry SET value='{}' WHERE key LIKE 'harness:%'");
  expect(() => pinnedExecutable(p.repo, "current", p.dir)).toThrow("integrity");
  db.exec("INSERT INTO runshape_registry(key,value) SELECT key,value FROM runshape_registry WHERE key LIKE 'pin:%'");
  expect(() => pinnedExecutable(p.repo, "current", p.dir)).toThrow("duplicate");
});
