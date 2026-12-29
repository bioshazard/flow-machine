import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, harnessId, type Composition, type Harness } from "../lib/runshape/core/index.ts";
import { sqliteRegistry } from "../lib/runshape/sqlite/index.ts";

const slot = { input: digest("task"), result: digest("decision") };
const review: Harness = {
  ...slot, gate: digest("accept"), output: digest("report"), instructions: "Review", model: "test", context: "fresh",
  tools: [], delegates: [], skills: [], limits: { wallMs: 10, tokens: 100, toolCalls: 0 },
};
const base: Composition = {
  graph: { artifact: digest("graph"), entrypoint: "main", lock: digest("lock"), slots: { review: slot } },
  bindings: { review }, segmentation: "single", limits: { wallMs: 20, transitions: 1, artifacts: 0 },
};
const candidate = { ...review, instructions: "Check the evidence" };
const catalog = "catalog.sqlite";
let cwd: string;

function run(script: string, ...args: string[]) {
  const cmd = [process.execPath, join(import.meta.dir, script), ...args];
  const { exitCode, stdout, stderr } = Bun.spawnSync({ cmd, cwd });
  if (exitCode) {
    expect(stdout.toString()).toBe("");
    throw new Error(stderr.toString());
  }
  return stdout.toString().trim();
}
const harness = (...args: string[]) => run("harness.ts", ...args);
const compose = (...args: string[]) => JSON.parse(run("compose.ts", "base.json", "review", ...args));

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "harness-"));
  writeFileSync(join(cwd, "base.json"), JSON.stringify(base));
  writeFileSync(join(cwd, "role.json"), JSON.stringify(candidate));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

test("publish prints a reusable digest and show includes separate source history", () => {
  const id = harness("publish", catalog, "role.json");
  expect(id).toBe(harnessId(candidate));
  expect(harness("publish", catalog, "role.json", "revision-2")).toBe(id);
  rmSync(join(cwd, "role.json"));
  expect(JSON.parse(harness("show", catalog, id))).toEqual({
    id, harness: candidate, sources: ["role.json", "revision-2"],
  });
  const options = ["--use", id, "--catalog", catalog];
  expect(compose(...options, "--extract")).toEqual(candidate);
  expect(compose(...options)).toEqual({ ...base, bindings: { review: candidate } });
});

test("digest selection requires one catalog and one exact, unmodified harness", () => {
  const id = harness("publish", catalog, "role.json");
  const options = ["--use", id, "--catalog", catalog];
  expect(() => compose("--use", id)).toThrow("--catalog");
  expect(() => compose("--catalog", catalog)).toThrow("--use");
  expect(() => compose("--catalog", catalog, "--use", "role.json")).toThrow("sha256:");
  expect(() => compose(...options, "--use", "role.json")).toThrow("at most once");
  expect(() => compose(...options, "--catalog", catalog)).toThrow("at most once");
  for (const flag of ["--agents", "--skill", "--recipe", "--policy", "--context"]) {
    expect(() => compose(...options, flag, "unused")).toThrow("pinned harness");
  }
  writeFileSync(join(cwd, "AGENTS.md"), "Check edge cases");
  expect(compose("--use", "role.json", "--agents", "AGENTS.md", "--extract"))
    .toEqual({ ...candidate, agents: ["Check edge cases"] });
});

test("reads fail for missing catalogs, malformed IDs, other release kinds and incompatible bindings", () => {
  const id = harnessId(candidate);
  expect(() => harness("show", catalog, id)).toThrow();
  expect(() => compose("--use", id, "--catalog", catalog)).toThrow();
  expect(existsSync(join(cwd, catalog))).toBe(false);
  expect(() => harness("show", catalog)).toThrow("show");
  expect(() => harness("show", catalog, "sha256:bad")).toThrow("sha256:");
  using db = new Database(join(cwd, catalog));
  const registry = sqliteRegistry(db);
  const composition = registry.publish(base, "source");
  const wrong = registry.publishHarness({ ...review, gate: digest("other") }, "source");
  expect(() => harness("show", catalog, composition)).toThrow();
  expect(() => compose("--use", composition, "--catalog", catalog)).toThrow();
  expect(() => compose("--use", wrong, "--catalog", catalog)).toThrow("Incompatible");
});
