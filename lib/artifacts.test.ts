import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotArtifact } from "./artifacts.ts";

const signal = new AbortController().signal;
function fixture() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "artifact-"));
  const source = join(dir, "source");
  const cwd = join(dir, "worktree");
  mkdirSync(source);
  mkdirSync(cwd);
  return { dir, source, cwd, [Symbol.dispose]() { rmSync(dir, { recursive: true, force: true }); } };
}

test("pin the complete public tree and copy the verified bytes after the host source disappears", async () => {
  using p = fixture();
  mkdirSync(join(p.source, ".cursor-plugin"));
  mkdirSync(join(p.source, "empty"));
  writeFileSync(join(p.source, ".cursor-plugin/plugin.json"), "{}");
  writeFileSync(join(p.source, ".gitignore"), "*.log");
  writeFileSync(join(p.source, "LICENSE"), "terms");
  writeFileSync(join(p.source, "run"), "echo ok", { mode: 0o755 });
  const binary = Buffer.from([0, 255, 254]);
  writeFileSync(join(p.source, "asset"), binary);
  const snapshot = snapshotArtifact(p.source);
  expect(snapshot.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(snapshot).toMatchObject({ files: 5, bytes: 22 });
  expect(Object.isFrozen(snapshot)).toBeTrue();
  rmSync(p.source, { recursive: true });
  expect(snapshot.read()).toBe(".cursor-plugin/plugin.json\n.gitignore\nLICENSE\nasset\nrun");
  expect(snapshot.read("LICENSE")).toBe("terms");
  expect(() => snapshot.read("asset")).toThrow();
  mkdirSync(join(p.cwd, "vendor"));
  await snapshot.copy(p.cwd, "vendor/plugins/pstack", signal);
  const copy = join(p.cwd, "vendor/plugins/pstack");
  expect(snapshotArtifact(copy, snapshot.digest).files).toBe(5);
  expect(readFileSync(join(copy, "asset"))).toEqual(binary);
  expect(statSync(join(copy, "run")).mode & 0o111).toBe(0o111);
  expect(statSync(join(copy, "LICENSE")).mode & 0o111).toBe(0);
  expect(readdirSync(join(copy, "empty"))).toEqual([]);
});

test("identity follows the relative path, executable bit and exact bytes", () => {
  using p = fixture();
  const file = join(p.source, "file");
  writeFileSync(file, "old");
  const { digest } = snapshotArtifact(p.source);
  expect(digest).toBe("sha256:0a464ff4730d07cf0464e56bfe7fe2c9f8046b6d3eda03524f0f7e78f5c746e2");
  const verify = () => snapshotArtifact(p.source, digest);
  expect(() => snapshotArtifact(p.source, "")).toThrow("digest");
  writeFileSync(file, "new");
  expect(verify).toThrow("digest");
  writeFileSync(file, "old");
  chmodSync(file, 0o755);
  expect(verify).toThrow("digest");
  chmodSync(file, 0o644);
  expect(verify().digest).toBe(digest);
  renameSync(file, file + ".txt");
  expect(verify).toThrow("digest");
});

test("bounded pages preserve complete paths and UTF-8 text and allow only exact references", () => {
  using p = fixture();
  const text = "x".repeat(31_899) + "🌞end";
  writeFileSync(join(p.source, "guide"), text);
  writeFileSync(join(p.source, "binary"), "x\0y");
  const names = Array.from({ length: 160 }, (_, i) => "z".repeat(200) + i);
  for (const name of names) writeFileSync(join(p.source, name), "");
  const a = snapshotArtifact(p.source);
  for (const path of [undefined, "guide"]) {
    const first = a.read(path);
    expect(first.length).toBeLessThanOrEqual(32_000);
    expect(first).not.toContain(p.dir);
    const [, body, next] = first.match(/^([\s\S]*)\n\[next offset: (\d+)\]$/)!;
    if (path) expect(body).toBe("x".repeat(31_899));
    else expect(body.endsWith("\n")).toBeTrue();
    expect(body + a.read(path, Number(next))).toBe(path ? text : ["binary", "guide", ...names.sort()].join("\n"));
  }
  for (const ref of [join(p.source, "guide"), "./guide", "../guide", "binary", ""]) {
    expect(() => a.read(ref)).toThrow();
  }
  for (const offset of [-1, 1.5, Infinity, text.length + 1]) expect(() => a.read("guide", offset)).toThrow();
});

test("reject a linked root or entry, special file, Git metadata or oversized source without revealing host paths", () => {
  using p = fixture();
  const bad = join(p.source, "bad");
  const outside = join(p.dir, "host");
  writeFileSync(outside, "host-only");
  symlinkSync(p.source, join(p.dir, "alias"));
  expect(() => snapshotArtifact(join(p.dir, "alias"))).toThrow();
  for (const create of [
    () => symlinkSync(outside, bad), () => symlinkSync(p.cwd, bad), () => linkSync(outside, bad),
    () => execFileSync("mkfifo", [bad]), () => mkdirSync(join(bad, ".GiT"), { recursive: true }),
    () => { writeFileSync(bad, ""); truncateSync(bad, 33 * 1024 * 1024); },
  ]) {
    create();
    expect(() => snapshotArtifact(p.source)).toThrow(/^Cannot snapshot artifact[^/]*$/);
    rmSync(bad, { recursive: true, force: true });
  }
});

test("never overwrite, cross links or nested repositories, or leave partial work on cancellation", async () => {
  using p = fixture();
  writeFileSync(join(p.source, "file"), "data");
  const a = snapshotArtifact(p.source);
  mkdirSync(join(p.cwd, "exists"));
  mkdirSync(join(p.cwd, "nested/.git"), { recursive: true });
  symlinkSync(p.source, join(p.cwd, "escape"));
  symlinkSync("missing", join(p.cwd, "dangling"));
  const before = readdirSync(p.cwd);
  for (const path of ["", "..", "a/../b", "a//b", "/absolute", "c:\\outside", ".git/hooks", ".hidden", "a/.",
    "node_modules/a", "exists", "nested/a", "escape/a", "dangling"]) {
    await expect(a.copy(p.cwd, path, signal)).rejects.toThrow();
  }
  await expect(a.copy(p.cwd, "new", AbortSignal.abort())).rejects.toThrow();
  const controller = new AbortController();
  const inFlight = a.copy(p.cwd, "new/sub", controller.signal);
  controller.abort();
  await expect(inFlight).rejects.toThrow();
  expect(readdirSync(p.cwd)).toEqual(before);
  const pending = a.copy(p.cwd, "vendor/package", signal);
  symlinkSync(p.source, join(p.cwd, "vendor"));
  await expect(pending).rejects.toThrow();
  expect(readdirSync(p.source)).toEqual(["file"]);
});
