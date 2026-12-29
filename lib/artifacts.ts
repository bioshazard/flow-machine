import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  opendirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";

export type Artifact = {
  readonly digest: string;
  readonly files: number;
  readonly bytes: number;
  read(path?: string, offset?: number): string;
  copy(cwd: string, destination: string, signal: AbortSignal): Promise<void>;
};

const maxBytes = 32 * 1024 * 1024;
const maxEntries = 4096;
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
type File = { mode: "100644" | "100755"; data: Buffer };

function valid(path: string) {
  return path.length <= 512 && !/[\\:\x00-\x1f\x7f\uFFFD]/.test(path) &&
    path.split("/").every(part => part && !/[. ]$/.test(part) && !/^(?:\.git|git~1)$/i.test(part));
}

function capture(root: string) {
  const entries = new Map<string, File | undefined>(); // undefined preserves an empty directory
  let remaining = maxEntries;
  let bytes = 0;
  function walk(prefix: string) {
    const dir = opendirSync(join(root, prefix));
    let empty = true;
    try {
      for (let entry; (entry = dir.readSync());) {
        const name = prefix + entry.name;
        if (--remaining < 0 || !valid(name) || name.split("/").length > 32) throw new Error();
        empty = false;
        const path = join(root, name);
        if (entry.isDirectory()) {
          if (realpathSync(path) !== path) throw new Error();
          walk(name + "/");
          continue;
        }
        if (!entry.isFile()) throw new Error();
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = fstatSync(fd);
          bytes += info.size;
          if (!info.isFile() || info.nlink !== 1 || bytes > maxBytes) throw new Error();
          const data = Buffer.alloc(info.size);
          if (readSync(fd, data) !== data.length) throw new Error();
          entries.set(name, { mode: info.mode & 0o111 ? "100755" : "100644", data });
        } finally { closeSync(fd); }
      }
    } finally { dir.closeSync(); }
    if (empty && prefix) entries.set(prefix.slice(0, -1), undefined);
  }
  try {
    if (!root || realpathSync(root) !== resolve(root) || /(?:^|\/)\.git(?:\/|$)/i.test(resolve(root))) throw new Error();
    root = resolve(root);
    walk("");
  } catch {
    throw new Error("Cannot snapshot artifact. Check paths, links, file types and size limits.");
  }
  return { entries, bytes };
}

function page(text: string, offset: number, listing = false) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) throw new Error("Invalid artifact offset.");
  let end = offset + 31_900;
  if (end >= text.length) return text.slice(offset);
  if (listing) end = text.lastIndexOf("\n", end - 1) + 1;
  else if (/[\uDC00-\uDFFF]/.test(text[end])) end--;
  return text.slice(offset, end) + "\n[next offset: " + end + "]";
}

// Publish the first missing directory in one rename. Check existing ancestors
// after staging, without yielding between the check and rename in this worktree.
function publish(root: string, stage: string, parts: string[]) {
  let target = root;
  let source = stage;
  for (const part of parts) {
    target = join(target, part);
    source = join(source, part);
    const info = stat(target);
    if (!info) return renameSync(source, target);
    if (!info.isDirectory() || stat(join(target, ".git"))) throw new Error();
  }
  throw new Error();
}

// Use the same framing for host snapshots and independently observed files.
export function artifactDigest(entries: ReadonlyMap<string, File | undefined>) {
  const hash = createHash("sha256");
  for (const name of [...entries.keys()].sort()) {
    const file = entries.get(name);
    // Length-delimit the raw bytes, normalizing permissions to Git modes.
    hash.update(JSON.stringify([name, file?.mode ?? "040000", file?.data.length ?? 0]));
    if (file) hash.update(file.data);
  }
  return "sha256:" + hash.digest("hex");
}

// Only the host selects the trusted public source. Reads and copies never
// reopen it, even when it has moved or changed since the digest was checked.
export function snapshotArtifact(root: string, expected?: string): Artifact {
  const { entries, bytes } = capture(root);
  const files = [...entries.keys()].filter(name => entries.get(name)).sort();
  const digest = artifactDigest(entries);
  if (expected !== undefined && expected !== digest) throw new Error("Artifact digest mismatch.");
  const listing = files.join("\n");
  return Object.freeze({
    digest, files: files.length, bytes,
    read(path?: string, offset = 0) {
      if (path === undefined) return page(listing, offset, true);
      const file = entries.get(path);
      if (!file) throw new Error("Unavailable artifact file.");
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(file.data);
        if (text.includes("\0")) throw new Error();
      } catch { throw new Error("Expected a UTF-8 text artifact file."); }
      return page(text, offset);
    },
    async copy(cwd: string, destination: string, signal: AbortSignal) {
      signal.throwIfAborted();
      const parts = destination.split("/");
      if (!valid(destination) || parts.some(part => part.startsWith(".") || part.toLowerCase() === "node_modules")) {
        throw new Error("Expected a visible relative artifact destination.");
      }
      try {
        const root = realpathSync(cwd);
        const stage = mkdtempSync(join(root, ".artifact-"));
        try {
          const dir = join(stage, destination);
          mkdirSync(dir, { recursive: true });
          let count = 0;
          for (const [name, file] of entries) {
            if (count++ % 32 === 0) {
              await setImmediate();
              signal.throwIfAborted();
            }
            const path = join(dir, name);
            mkdirSync(file ? dirname(path) : path, { recursive: true });
            if (file) {
              writeFileSync(path, file.data, { flag: "wx" });
              chmodSync(path, file.mode === "100755" ? 0o755 : 0o644);
            }
          }
          signal.throwIfAborted();
          publish(root, stage, parts);
        } finally { rmSync(stage, { recursive: true, force: true }); }
      } catch {
        signal.throwIfAborted();
        throw new Error("Cannot copy artifact. Choose a new directory inside this worktree.");
      }
    },
  });
}
