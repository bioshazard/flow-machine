import { readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CredentialStore } from "@earendil-works/pi-ai";
import { compile, lit, num, obj, str } from "@earendil-works/pi-schema";
import lockfile from "proper-lockfile";

const provider = "openai-codex";
const isOAuth = compile(obj({
  type: lit("oauth"), access: str({ minLength: 1 }), refresh: str({ minLength: 1 }), expires: num(),
}, { open: true })).check;

function authPath() {
  const dir = process.env.PI_CODING_AGENT_DIR || "~/.pi/agent";
  return join(dir.replace(/^~(?=\/|$)/, () => homedir()), "auth.json");
}

// Pi AI owns OAuth. This store exposes only Codex and persists token rotation
// under the same cross-process lock used by the host Pi CLI.
export function codexCredentials(file = authPath()): CredentialStore {
  const store: CredentialStore = {
    async read(id, options) {
      if (id !== provider) return undefined;
      return store.modify(id, async () => undefined, options);
    },
    async list(options) {
      return (await store.read(provider, options)) ? [{ providerId: provider, type: "oauth" }] : [];
    },
    async delete() {
      throw new Error("Manage logins outside this CLI.");
    },
    async modify(id, update, { signal } = {}) {
      if (id !== provider) throw new Error("Only Codex OAuth is supported.");
      signal?.throwIfAborted();
      const path = await realpath(file).catch(error => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!path) return undefined;
      const release = await lockfile.lock(path, {
        stale: 30_000,
        retries: { retries: 30, minTimeout: 20, maxTimeout: 1000 },
      });
      try {
        signal?.throwIfAborted();
        const raw = await readFile(path, "utf8");
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(raw.replace(/^\uFEFF/, ""));
        } catch {
          throw new Error("Invalid JSON in Pi auth.json.");
        }
        const current: unknown = data?.[provider];
        if (!isOAuth(current)) return undefined;
        const next = await update(current);
        if (!next) return current;
        if (!isOAuth(next)) throw new Error("Invalid Codex OAuth refresh.");
        data[provider] = next;
        const temp = path + "." + crypto.randomUUID();
        try {
          await writeFile(temp, JSON.stringify(data, null, 2), { flag: "wx", mode: 0o600 });
          await rename(temp, path);
        } finally {
          await rm(temp, { force: true });
        }
        return next;
      } finally {
        await release();
      }
    },
  };
  return store;
}
