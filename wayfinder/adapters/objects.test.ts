import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localObjects } from "./objects.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "objects-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const note = "# Expiry\n\nPaid access continues — see [terms](terms.md).\n";

test("the Markdown survives reopening and identical writes reuse the original file", () => {
  const dir = join(root, "objects");
  const store = localObjects(dir);
  const ref = store.put(note);
  const file = ref.slice(7) + ".md";
  expect(ref).toBe("sha256:" + new Bun.CryptoHasher("sha256").update(note).digest("hex"));
  const first = statSync(join(dir, file));
  expect(first.mode & 0o077).toBe(0);
  expect(store.put(note)).toBe(ref);
  expect(statSync(join(dir, file)).ino).toBe(first.ino);
  expect(readdirSync(dir)).toEqual([file]);
  expect(localObjects(dir).get(ref)).toBe(note);
  expect(store.localPath(ref)).toBe(join(dir, file));
  expect(store.put(note.trim())).not.toBe(ref);
  expect(store.get(ref)).toBe(note);
});

test("unrecognized references, missing and corrupted objects fail without overwriting evidence", () => {
  const store = localObjects(root);
  for (const ref of ["../terms", "sha256:../terms", "sha256:" + "0".repeat(64)]) {
    expect(() => store.get(ref)).toThrow();
  }
  const ref = store.put(note);
  const file = join(root, readdirSync(root)[0]);
  writeFileSync(file, "changed");
  expect(() => store.get(ref)).toThrow("changed");
  expect(store.localPath(ref)).toBeUndefined();
  expect(() => store.put(note)).toThrow("changed");
  expect(readFileSync(file, "utf8")).toBe("changed");
  expect(readdirSync(root)).toHaveLength(1);
});

test("a link to matching bytes cannot stand in for an object or its directory", () => {
  const dir = join(root, "objects");
  const store = localObjects(dir);
  const ref = store.put(note);
  const file = join(dir, readdirSync(dir)[0]);
  const target = join(root, "elsewhere.md");
  renameSync(file, target);
  symlinkSync(target, file);
  expect(() => store.get(ref)).toThrow();
  expect(store.localPath(ref)).toBeUndefined();
  expect(() => store.put(note)).toThrow();
  const alias = join(root, "alias");
  symlinkSync(dir, alias);
  expect(() => localObjects(alias).put("another note")).toThrow();
  expect(readdirSync(dir)).toHaveLength(1);
});
