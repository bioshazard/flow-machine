import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { folder } from "./folder.ts";

const signal = new AbortController().signal;
function project() {
  const dir = mkdtempSync(join(tmpdir(), "folder-source-"));
  const root = join(dir, "project");
  mkdirSync(root);
  const source = folder(root, ref => !ref.includes("secret"), text => !text.includes("credential"));
  const file = (ref: string, text: string) => {
    const path = join(root, ref);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  return { root, file, source, [Symbol.dispose]() { rmSync(dir, { recursive: true, force: true }); } };
}

test("inspect a fresh folder without Git setup and recheck ignores before reading", async () => {
  using p = project();
  const { source, file, root } = p;
  expect(await source.search!("", signal)).toEqual([]);
  file("README.md", "Hello");
  file("docs/plan.md", "This is the plan");
  file("docs/drafts/soon.md", "draft");
  file("docs/.gitignore", "drafts/\n");
  file("private.md", "ignored");
  file(".gitignore", "private.md\n");
  file("nested/.git/HEAD", "ref: refs/heads/main");
  file("nested/readme.md", "other project");
  expect((await source.search!("", signal)).map(hit => hit.ref).sort()).toEqual(["README.md", "docs/plan.md"]);
  expect(await source.search!("PlaN", signal)).toEqual([{ ref: "docs/plan.md", title: "docs/plan.md" }]);
  expect(await source.read("docs/plan.md", signal)).toBe("This is the plan");
  file("docs/.gitignore", "*.md\n");
  for (const name of ["docs/plan.md", "private.md", "nested/readme.md"]) {
    await expect(source.read(name, signal)).rejects.toThrow();
  }
  expect(existsSync(join(root, ".git"))).toBeFalse();
  execFileSync("git", ["init", "-q"], { cwd: root });
  file(".git/info/exclude", "README.md\n");
  expect(await source.search!("", signal)).toEqual([]);
  await expect(source.read("README.md", signal)).rejects.toThrow();
});

test("refuse hidden, filtered, non-text, linked and out-of-scope files even by exact reference", async () => {
  using p = project();
  const { source, file, root } = p;
  for (const name of ["../outside/file", "secrets.json", ".env", "node_modules/foo", "hardlink"]) file(name, "sensitive");
  linkSync(join(root, "hardlink"), join(root, "other"));
  symlinkSync("../outside/file", join(root, "link"));
  symlinkSync("../outside", join(root, "dir"));
  file("binary", "hello\0world");
  file("large", "x".repeat(64_001));
  expect(await source.search!("", signal)).toEqual([]);
  file("key", "-----BEGIN PRIVATE KEY-----");
  file("settings", "credential");
  for (const ref of ["../outside/file", "secrets.json", ".env", "node_modules/foo", "hardlink", "link", "dir/file",
    "binary", "large", "key", "settings", join(root, "key")]) {
    await expect(source.read(ref, signal)).rejects.toThrow();
  }
  await expect(source.search!("", AbortSignal.abort())).rejects.toThrow();
  await expect(source.read("key", AbortSignal.abort())).rejects.toThrow();
  renameSync(root, root + "-original");
  mkdirSync(root);
  file("other.md", "Other project");
  await expect(source.read("other.md", signal)).rejects.toThrow("changed");
  await expect(source.search!("", signal)).rejects.toThrow("changed");
});
