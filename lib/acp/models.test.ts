import { expect, test } from "bun:test";
import { client, ndJsonStream } from "@agentclientprotocol/sdk";
import { client as v2 } from "@agentclientprotocol/sdk/experimental/v2";
import { createAgent } from "./index.ts";
import { modelOptions } from "./models.ts";

test("compare numeric generations while retaining other providers, unversioned IDs and same-generation order", () => {
  const ids = ["gpt-6-sol", "other/gpt-7", "gpt-6.2-sol", "local", "gpt-6.10-astra", "gpt-6.2-astra", "gpt-5.6"];
  const models = ids.map(id => ({ id, name: id, images: false }));
  expect(modelOptions(models).map(o => o.value)).toEqual([
    "gpt-6.10-astra", "other/gpt-7", "gpt-6.2-sol", "local", "gpt-6.2-astra", "gpt-6-sol", "gpt-5.6",
  ]);
  expect(models.map(m => m.id)).toEqual(ids);
});

function testStream(prefix: string) {
  const models = ["gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra"]
    .map(id => ({ id: prefix + id, name: id.toUpperCase(), images: true }));
  const input = new TransformStream<Uint8Array>(), output = new TransformStream<Uint8Array>();
  const agent = createAgent({
    name: "test",
    async open() {
      return { models, model: models[1].id, history: [], commands: [],
        async prompt() {}, async setModel() {}, abort() {}, close() {} };
    },
  });
  agent.connect(ndJsonStream(output.writable, input.readable));
  return ndJsonStream(input.writable, output.readable);
}

function expectNewestFirst(configOptions: unknown, prefix: string) {
  expect(configOptions).toMatchObject([{ currentValue: prefix + "gpt-6.2-sol", options: [
    { name: "GPT-6.3-ASTRA", value: prefix + "gpt-6.3-astra" },
    { name: "GPT-6.2-SOL", value: prefix + "gpt-6.2-sol" },
    { name: "GPT-6.1-TERRA", value: prefix + "gpt-6.1-terra" },
  ] }]);
}

test("ACP v1 displays the newest model first without replacing the selected model", async () => {
  const peer = client().onNotification("session/update", () => {}).connect(testStream(""));
  try {
    await peer.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const { configOptions } = await peer.agent.request("session/new", { cwd: process.cwd(), mcpServers: [] });
    expectNewestFirst(configOptions, "");
  } finally { peer.close(); }
});

test("ACP v2 preserves provider-qualified model IDs and selection when sorting", async () => {
  const peer = v2().onNotification("session/update", () => {}).connect(testStream("openai-codex/"));
  try {
    await peer.agent.request("initialize", { protocolVersion: 2, info: { name: "test", version: "1" }, capabilities: {} });
    const { configOptions } = await peer.agent.request("session/new", { cwd: process.cwd() });
    expectNewestFirst(configOptions, "openai-codex/");
  } finally { peer.close(); }
});

function effortStream() {
  const models = ["plain", "tunable"].map(id => ({ id, name: id, images: false }));
  const options = [{ id: "quick", name: "Quick" }, { id: "deep", name: "Deep", description: "Extra passes" }];
  const input = new TransformStream<Uint8Array>(), output = new TransformStream<Uint8Array>();
  createAgent({
    name: "test",
    async open() {
      let model = "plain", current = "quick", locked = false;
      return {
        models, commands: [], history: [],
        get model() { return model; },
        get effort() { return model === "tunable" ? { current, locked, options } : undefined; },
        async setModel(id) { model = id; },
        async setEffort(id) { current = id; },
        async prompt() { locked = true; }, abort() {}, close() {},
      };
    },
  }).connect(ndJsonStream(output.writable, input.readable));
  return ndJsonStream(input.writable, output.readable);
}

test("v1 offers effort only for the selected model and rejects conflicting edits after it locks", async () => {
  const peer = client().onNotification("session/update", () => {}).connect(effortStream());
  try {
    const rpc = peer.agent;
    await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const { sessionId, configOptions } = await rpc.request("session/new", { cwd: process.cwd(), mcpServers: [] });
    const select = (configId: string, value: string) => rpc.request("session/set_config_option", { sessionId, configId, value });
    expect(configOptions).toHaveLength(1);
    expect(await select("effort", "deep").catch(error => error)).toMatchObject({ code: -32602 });
    expect((await select("model", "tunable")).configOptions[1]).toMatchObject({
      id: "effort", category: "thought_level", currentValue: "quick",
      options: [{ value: "quick", name: "Quick" }, { value: "deep", name: "Deep", description: "Extra passes" }],
    });
    await select("effort", "deep");
    await rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Begin" }] });
    expect(await select("effort", "quick").catch(error => error)).toMatchObject({ code: -32602 });
    expect((await select("effort", "deep")).configOptions[1].currentValue).toBe("deep");
    expect((await select("model", "plain")).configOptions).toHaveLength(1);
  } finally { peer.close(); }
});

test("v2 applies initial selections in order and rejects duplicate IDs", async () => {
  const peer = v2().onNotification("session/update", () => {}).connect(effortStream());
  try {
    const rpc = peer.agent;
    await rpc.request("initialize", { protocolVersion: 2, info: { name: "test", version: "1" }, capabilities: {} });
    const model = { type: "id" as const, configId: "model", value: "tunable" };
    const effort = { type: "id" as const, configId: "effort", value: "deep" };
    const start = (...configOptions: typeof model[]) => rpc.request("session/new", { cwd: process.cwd(), configOptions });
    expect(await start(model, model).catch(error => error)).toMatchObject({ code: -32602 });
    expect((await start(effort, model)).configOptions?.[1]).toMatchObject({ configId: "effort", currentValue: "quick" });
    const { sessionId, configOptions } = await start(model, effort);
    expect(configOptions?.[1]).toMatchObject({ configId: "effort", category: "thought_level", currentValue: "deep" });
    const changed = await rpc.request("session/set_config_option", { sessionId, ...effort, value: "quick" });
    expect(changed.configOptions[1]).toMatchObject({ configId: "effort", currentValue: "quick" });
  } finally { peer.close(); }
});
