import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { codexCredentials } from "./auth.ts";

const id = "openai-codex";
const expired = { type: "oauth", access: "old", refresh: "old-refresh", expires: 1 } as const;
const other = { type: "api_key", key: "unrelated" };
let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-xstate-"));
  file = join(dir, "auth.json");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("two clients sharing an expired login rotate it once and preserve other providers", async () => {
  await writeFile(file, JSON.stringify({ [id]: expired, other }));
  let count = 0;
  const rotated = { ...expired, access: "new", refresh: "new-refresh", expires: Date.now() + 3600000 };
  function client() {
    const models = createModels({ credentials: codexCredentials(file) });
    const provider = openaiCodexProvider();
    provider.auth.oauth = {
      ...provider.auth.oauth!,
      async refresh() {
        count++;
        await Bun.sleep(30);
        return rotated;
      },
      async toAuth(credential) {
        return { apiKey: credential.access };
      },
    };
    models.setProvider(provider);
    return models;
  }
  const auth = await Promise.all([client().getAuth(id), client().getAuth(id)]);
  expect(auth.map(a => a?.auth.apiKey)).toEqual(["new", "new"]);
  expect(count).toBe(1);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ [id]: rotated, other });
  expect((await stat(file)).mode & 0o777).toBe(0o600);
});

test("a missing or non-OAuth login stays untouched", async () => {
  const store = codexCredentials(file);
  expect(await store.read(id)).toBeUndefined();
  expect(await Bun.file(file).exists()).toBe(false);
  const original = JSON.stringify({ [id]: other, other: expired });
  await writeFile(file, original);
  expect(await store.read(id)).toBeUndefined();
  expect(await store.read("other")).toBeUndefined();
  expect(await readFile(file, "utf8")).toBe(original);
});

test("refresh failure releases the lock without losing the login", async () => {
  await writeFile(file, JSON.stringify({ [id]: expired }));
  const store = codexCredentials(file);
  await expect(store.modify(id, async () => { throw new Error("offline"); })).rejects.toThrow("offline");
  expect(await store.read(id)).toEqual(expired);
});
