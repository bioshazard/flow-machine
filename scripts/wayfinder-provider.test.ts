import { expect, test } from "bun:test";
import { client, ndJsonStream } from "@agentclientprotocol/sdk";
import { client as v2 } from "@agentclientprotocol/sdk/experimental/v2";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAgent } from "../lib/acp/index.ts";
import { pinnedExecutable } from "../wayfinder/compose.ts";
import { installWayfinder } from "./install-wayfinder.ts";
import { executableKey, installedProvider } from "./wayfinder-provider.ts";

const root = resolve(import.meta.dir, "..");
const prepare = (path: string) => symlinkSync(join(root, "node_modules"), join(path, "node_modules"));

test("local installs leave stable and its executable untouched until explicit promotion from a clean tag", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "wayfinder-channels-")));
  const source = join(home, "source");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: source });
  const promote = () => installWayfinder(source, home, { prepare, channel: "stable" });
  try {
    const dev = installWayfinder(root, home, { prepare });
    expect(dev).toBe(join(home, "dev/scripts/wayfinder-provider-dev.ts"));
    expect(existsSync(dev)).toBe(true);
    expect(existsSync(join(home, "current"))).toBe(false);
    const first = realpathSync(join(home, "dev"));
    cpSync(first, source, { recursive: true, filter: path => !path.endsWith("node_modules") });
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--no-gpg-sign", "-qm", "release");
    expect(promote).toThrow("Git tag");
    git("tag", "--no-sign", "release");
    expect(promote()).toBe(join(home, "current/scripts/wayfinder-provider.ts"));
    expect(realpathSync(join(home, "current"))).toBe(first);

    appendFileSync(join(source, "wayfinder/recipes.ts"), "\n// local recipe change\n");
    expect(promote).toThrow("clean checkout");
    expect(installWayfinder(source, home, { prepare, channel: "dev" })).toBe(dev);
    expect(realpathSync(join(home, "dev"))).not.toBe(first);
    expect(realpathSync(join(home, "current"))).toBe(first);
    expect(realpathSync(join(home, "executables", executableKey(first)))).toBe(first);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("one provider upgrades new sessions and reconnects both ACP versions to the original executable", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "wayfinder-install-")));
  const cwd = join(home, "empty");
  mkdirSync(cwd);
  const previous = process.env.XDG_STATE_HOME;
  const previousBudget = process.env.FLOW_BUDGET_PROFILE;
  const previousModel = process.env.PI_MODEL;
  delete process.env.FLOW_BUDGET_PROFILE;
  delete process.env.PI_MODEL;
  process.env.XDG_STATE_HOME = join(home, "state");
  const app = installedProvider(home, ["--check", "true"], "dev");
  function stream() {
    const input = new TransformStream<Uint8Array>(), output = new TransformStream<Uint8Array>();
    createAgent(app).connect(ndJsonStream(output.writable, input.readable));
    return ndJsonStream(input.writable, output.readable);
  }
  const peer = client().onNotification("session/update", () => {}).connect(stream());
  const next = v2().onNotification("session/update", () => {}).connect(stream());
  try {
    const path = installWayfinder(root, home, { prepare });
    const first = realpathSync(join(home, "dev"));
    symlinkSync(first, join(home, "current"));
    const rpc = peer.agent;
    await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    async function start(chooseStandard = false) {
      const { sessionId, configOptions } = await rpc.request("session/new", { cwd, mcpServers: [] });
      expect(configOptions?.find(c => c.id === "effort")).toMatchObject({
        category: "thought_level", currentValue: "generous",
        options: [{ value: "standard", name: "Standard" }, { value: "generous", name: "Generous" }],
      });
      if (chooseStandard) {
        await rpc.request("session/set_config_option", { sessionId, configId: "effort", value: "standard" });
      }
      await rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "/status" }] });
      await rpc.request("session/close", { sessionId });
      return sessionId;
    }
    const sessionId = await start(true);
    const pin = pinnedExecutable(cwd, sessionId)!;
    const source = join(home, "upgrade");
    cpSync(first, source, { recursive: true, filter: path => !path.endsWith("node_modules") });
    appendFileSync(join(source, "wayfinder/compose.ts"), "\n// new executable\n");
    expect(() => installWayfinder(source, home, { prepare() { throw new Error("offline"); } })).toThrow("offline");
    expect(realpathSync(join(home, "dev"))).toBe(first);
    expect(installWayfinder(source, home, { prepare })).toBe(path);
    const second = await start();
    expect(pinnedExecutable(cwd, second)).toBeDefined();
    expect(pinnedExecutable(cwd, second)?.artifact).not.toBe(pin.artifact);
    const stable = installedProvider(home, ["--check", "true"]);
    const signal = new AbortController().signal;
    const fresh = await stable.open({ cwd, id: "stable", resume: false, signal, emit() {} });
    async function access(session: typeof fresh) {
      let text = "";
      await session.prompt({ input: "/access", images: [], signal, write(chunk) { text += chunk; } });
      return text;
    }
    try {
      const report = await access(fresh);
      expect(report).not.toContain("can run Bash");
      expect(report).toContain("Standard budget per fresh implementation worker · 1,500,000 tokens excluding cache reads");
      expect(report).toContain("Up to 2 ticket workers at once.");
    } finally { await fresh.close(); }
    expect(pinnedExecutable(cwd, "stable")).toEqual(pin);
    // ACP supplies an authorizer even when the client denies every request.
    // A direct caller without that capability cannot reopen a shell-enabled pin.
    const resume = { cwd, id: second, resume: true, signal, emit() {} };
    await expect(stable.open(resume)).rejects.toThrow("ungranted tool");
    const reopened = await stable.open({ ...resume, authorizeCommand: async () => false });
    try {
      const report = await access(reopened);
      expect(report).toContain("can run Bash");
      expect(report).toContain("Generous budget per fresh implementation worker · 10,000,000 tokens excluding cache reads");
      expect(report).toContain("Up to 4 ticket workers at once.");
    } finally { await reopened.close(); }
    process.env.FLOW_BUDGET_PROFILE = "standard";
    const override = await app.open({ cwd, id: "override", resume: false, signal, emit() {} });
    try { expect(await access(override)).toContain("Standard budget"); }
    finally { await override.close(); }
    delete process.env.FLOW_BUDGET_PROFILE;
    const loaded = await rpc.request("session/load", { sessionId, cwd, mcpServers: [] });
    expect(loaded.configOptions?.find(c => c.id === "effort")?.currentValue).toBe("standard");
    await rpc.request("session/close", { sessionId });
    await next.agent.request("initialize", { protocolVersion: 2, info: { name: "test", version: "1" }, capabilities: {} });
    // A stale preference from another thread cannot replace the saved budget.
    const resumed = await next.agent.request("session/resume", { sessionId, cwd,
      configOptions: [{ type: "id", configId: "effort", value: "generous" }] });
    expect(resumed.configOptions?.find(c => c.configId === "effort")).toMatchObject({
      currentValue: "standard", options: [{ value: "standard" }, { value: "generous" }],
    });
    await next.agent.request("session/close", { sessionId });
    expect(pinnedExecutable(cwd, sessionId)).toEqual(pin);
    const index = join(home, "executables", executableKey(first));
    rmSync(index);
    await expect(rpc.request("session/load", { sessionId, cwd, mcpServers: [] })).rejects.toThrow();
    const upgraded = realpathSync(join(home, "dev"));
    symlinkSync(upgraded, index);
    expect(() => installWayfinder(first, home, { prepare })).toThrow("pinned Wayfinder executable");
    expect(realpathSync(join(home, "dev"))).toBe(upgraded);
  } finally {
    peer.close();
    next.close();
    if (previousBudget === undefined) delete process.env.FLOW_BUDGET_PROFILE;
    else process.env.FLOW_BUDGET_PROFILE = previousBudget;
    if (previousModel === undefined) delete process.env.PI_MODEL;
    else process.env.PI_MODEL = previousModel;
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});
