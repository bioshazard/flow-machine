import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ObjectStore } from "../application/ports.ts";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function localObjects(dir: string) {
  function path(key: string) {
    if (!lstatSync(dir).isDirectory()) throw new Error("Invalid object directory.");
    return join(dir, key + ".md");
  }

  function get(ref: string) {
    const key = /^sha256:([a-f0-9]{64})$/.exec(ref)?.[1];
    if (!key) throw new Error("Invalid object reference.");
    const fd = openSync(path(key), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw new Error("Expected a regular object file.");
      const bytes = readFileSync(fd);
      if (hash(bytes) !== key) throw new Error("Object content has changed.");
      return bytes.toString("utf8");
    } finally { closeSync(fd); }
  }

  return {
    get,
    localPath(ref) {
      // Apply the same integrity and symlink checks as an in-chat read.
      try {
        get(ref);
        return path(ref.slice(7));
      } catch { return undefined; }
    },
    put(markdown) {
      const bytes = Buffer.from(markdown);
      const key = hash(bytes);
      const ref = "sha256:" + key;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const destination = path(key);
      // Publish the complete file atomically. A retry can reuse an existing
      // object only after checking its contents.
      const staged = join(dir, "." + randomUUID());
      try {
        writeFileSync(staged, bytes, { flag: "wx", mode: 0o600, flush: true });
        try { linkSync(staged, destination); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          get(ref);
        }
      } finally { rmSync(staged, { force: true }); }
      return ref;
    },
  } satisfies ObjectStore;
}
