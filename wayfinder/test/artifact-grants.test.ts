import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { snapshotArtifact } from "../../lib/artifacts.ts";
import { projectArtifacts } from "../adapters/artifacts.ts";
import { open, projectState } from "../compose.ts";
import { project, testing } from "./subscriptions.ts";

test("host registration pins a single checkout and rejects drift on reopen", async () => {
  using p = project();
  using other = project();
  const source = join(p.dir, "public");
  mkdirSync(source, { recursive: true });
  const file = join(source, "LICENSE");
  writeFileSync(file, "MIT");
  const { digest } = snapshotArtifact(source);
  const options = { repo: p.repo, dir: p.dir, check: ["true"] };
  const register = (pin: string) => Bun.spawnSync({
    cmd: [process.execPath, resolve(import.meta.dir, "../../scripts/grant-artifact.ts"), p.repo, "A", "upstream", source, pin],
    env: { ...process.env, XDG_STATE_HOME: p.dir },
  });
  const path = join(projectState(p.repo, p.dir).dir, "artifacts.json");
  writeFileSync(join(p.repo, "artifacts.json"), "not host configuration");
  const before = open({ ...options, id: "before" });
  expect(before.artifacts).toEqual([]);
  await before.close();
  expect(register("sha256:" + "0".repeat(64)).exitCode).not.toBe(0);
  expect(register(digest).exitCode).toBe(0);
  const manifest = readFileSync(path, "utf8");
  expect(register(digest).exitCode).not.toBe(0);
  expect(readFileSync(path, "utf8")).toBe(manifest);
  expect(projectArtifacts(projectState(other.repo, p.dir).dir)).toEqual([]);
  expect(() => open({ ...options, id: "before", resume: true })).toThrow();
  const after = open({ ...options, id: "after" });
  expect(after.artifacts).toEqual([{ id: "upstream", ticket: "A", digest, files: 1, bytes: 3 }]);
  expect(after.composition).not.toBe(before.composition);
  await after.close();
  writeFileSync(file, "changed");
  expect(() => open({ ...options, id: "after", resume: true })).toThrow("digest mismatch");
  writeFileSync(path, manifest.replace(digest, snapshotArtifact(source).digest));
  expect(() => open({ ...options, id: "after", resume: true })).toThrow();
}, 20_000);

test("local manifests reject links, relative paths and missing pins", () => {
  using p = project();
  mkdirSync(p.dir);
  const path = join(p.dir, "artifacts.json");
  for (const record of [{ root: p.repo }, { root: ".", digest: "sha256:" + "a".repeat(64) }]) {
    writeFileSync(path, JSON.stringify([{ id: "sample", ticket: "A", ...record }]));
    expect(() => projectArtifacts(p.dir)).toThrow("local artifact list");
  }
  symlinkSync(path, join(p.repo, "artifacts.json"));
  expect(() => projectArtifacts(p.repo)).toThrow("local artifact list");
});

test("an exact match from another ticket cannot bypass binary review", async () => {
  using p = project();
  const source = join(p.dir, "icons");
  mkdirSync(source, { recursive: true });
  const bytes = Buffer.from([0, 4, 0]);
  writeFileSync(join(source, "icon"), bytes);
  const grant = { id: "icons", ticket: "elsewhere", ...snapshotArtifact(source) };
  const effort = open({ repo: p.repo, dir: p.dir, id: "unrelated", check: ["true"], artifacts: [grant],
    async executor(job, _, _model, cwd) {
      if (job.slot === "interview") return { kind: "small", text: "Add the icon.", testing };
      if (job.slot !== "implement") throw new Error("Unapproved import reached review.");
      mkdirSync(join(cwd!, "images"));
      writeFileSync(join(cwd!, "images/icon"), bytes);
      return { kind: "candidate", text: "Ready" };
    },
  });
  try {
    const proposal = await effort.turn({ type: "say", text: "Add the icon." });
    const result = await effort.turn({ type: "approve", revision: proposal.revision!, build: true });
    expect(result).toMatchObject({ phase: "blocked", reviewBlock: "binary" });
  } finally { await effort.close(); }
}, 20_000);
