import { expect, test } from "bun:test";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { contentText, createFauxCore, fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { createPi, type Pi } from "../../pi.ts";
import { compositionId, digest, loadSkillTool, type Harness } from "../core/index.ts";
import { bindGraph, bindHarness, type Trace } from "../sdk/index.ts";
import { executePi, skillReader } from "./index.ts";

const contract = { input: digest("input"), output: digest("output"), result: digest("result"), gate: digest("gate") };
const harness: Harness = {
  ...contract,
  instructions: "Inspect the file.", model: "worker", skills: [], context: "fresh", delegates: [],
  tools: [], limits: { wallMs: 1000, tokens: 100, toolCalls: 1 },
};
const hooks = {
  signal: new AbortController().signal, invocation: "test", turn() {}, artifact() {},
  model: () => () => {}, tool: () => () => {},
};
const connect = async () => { throw new Error("Unexpected connection."); };
const write = { name: "write", description: "Write a file.", parameters: obj({}) };

async function runPi(pi: Pi, events: Trace[], options: {
  execute: AgentTool["execute"];
  tokens?: number;
  toolCalls?: number;
}) {
  const tool = { ...write, parameters: obj({ text: str() }) };
  const limits = { ...harness.limits, tokens: options.tokens ?? 1000, toolCalls: options.toolCalls ?? 1 };
  const composition = {
    graph: {
      artifact: digest("build"), lock: digest("lock"), entrypoint: "main",
      slots: { work: { input: contract.input, result: contract.result } },
    },
    bindings: { work: { ...harness, tools: [tool], limits } },
    segmentation: "task", limits: { wallMs: 2000, transitions: 1, artifacts: 0 },
  };
  const selection = { process: "test", composition: compositionId(composition) };
  const usage: number[] = [];
  const object = (v: unknown) => typeof v === "object" && v !== null;
  const work = bindHarness("work", {
    contract, input: object, output: object, result: object, gate: output => output,
    async execute(h, hooks, input) {
      const output = await executePi(h, hooks, {
        connect: async () => pi,
        input, schema: obj({}), usage: count => usage.push(count),
        tools: [{ ...tool, label: "Write", execute: options.execute }],
      });
      return { output };
    },
  });
  const openSession = bindGraph(composition, [work]);
  const session = openSession({
    composition, pin: { ...selection, snapshot: digest(selection) }, emit: event => events.push(event),
  });
  const receipt = await work(session, { task: "private input" }, hooks.signal);
  session.close(receipt.status);
  expect(JSON.stringify(events)).not.toContain("private");
  expect(events.filter(e => e.type === "turn").map(e => e.tokens)).toEqual(usage);
  return receipt;
}

test("each harness selects the reasoning level passed to Pi's streamSimple", async () => {
  const provider = createFauxCore({ models: [{ id: "faux-1", reasoning: true }] });
  provider.setResponses([reply("{}"), reply("{}"), reply("{}")]);
  const levels: (string | undefined)[] = [];
  const pi = createPi(provider.getModel(), (model, context, options) => {
    levels.push(options?.reasoning);
    return provider.streamSimple(model, context, options);
  });
  const request = { connect: async () => pi, input: {}, schema: obj({}) };
  await executePi({ ...harness, reasoning: "medium" }, hooks, request);
  await executePi(harness, hooks, request);
  await executePi({ ...harness, reasoning: "off" }, hooks, request);
  expect(levels).toEqual(["medium", undefined, undefined]);
});

test("Pi charges each reply before tools and traces the observed calls", async () => {
  for (const tokens of [1, 1000]) {
    const provider = createFauxCore({});
    const args = { text: "private arguments" };
    const content = [{ type: "text" as const, text: "private result" }];
    provider.setResponses([reply(fauxToolCall("write", args), { stopReason: "toolUse" }), reply("{}")]);
    const events: Trace[] = [];
    const started: unknown[] = [];
    const pi = createPi(provider.getModel(), (...args) => {
      started.push(events.at(-1)?.call);
      return provider.streamSimple(...args);
    });
    const receipt = await runPi(pi, events, {
      tokens,
      async execute() {
        started.push(events.at(-1)?.call);
        return { content, details: undefined };
      },
    });
    const over = tokens === 1;
    expect(receipt.status).toBe(over ? "exhausted" : "completed");
    expect(provider.state.callCount).toBe(over ? 1 : 2);
    for (const turn of events.filter(e => e.type === "turn")) {
      expect(turn).toMatchObject({ contextUsed: turn.tokens, contextSize: provider.getModel().contextWindow });
      expect(turn.breakdown).toEqual({ input: expect.any(Number), output: expect.any(Number), cacheRead: 0, cacheWrite: 0 });
    }
    expect(events.map(e => e.type).filter(t => t === "turn" || t === "tool"))
      .toEqual(over ? ["turn"] : ["turn", "tool", "turn"]);
    const calls = events.filter(e => e.type === "call.start" && e.kind !== "gate");
    const ends = events.filter(e => e.type === "call.end" && e.kind !== "gate");
    expect(calls.map(e => e.kind)).toEqual(over ? ["model"] : ["model", "tool", "model"]);
    expect(calls.map(e => e.call)).toEqual(started);
    expect(ends.map(e => e.call)).toEqual(started);
    expect(ends.map(e => e.status)).toEqual(over ? ["exhausted"] : ["completed", "completed", "completed"]);
    expect(events.filter(e => e.type === "turn").map(e => e.call))
      .toEqual(calls.filter(e => e.kind === "model").map(e => e.call));
    if (!over) {
      expect(calls[0]).toMatchObject({ model: "worker", request: expect.stringMatching(/^sha256:/) });
      expect(calls[2].request).not.toBe(calls[0].request);
      expect(calls[1]).toMatchObject({ name: "write", policy: "allowed", request: digest(args) });
      expect(ends[1].response).toBe(digest(content));
      expect(ends[2].response).toBe(digest(reply("{}").content));
    }
  }
});

test("Pi records tool failures and denials even when the model can recover", async () => {
  for (const outcome of ["denied", "throw", "error"]) {
    const provider = createFauxCore({});
    provider.setResponses([
      reply(fauxToolCall("write", { text: "private argument" }), { stopReason: "toolUse" }), reply("{}"),
    ]);
    const events: Trace[] = [];
    let executed = false;
    const denied = outcome === "denied";
    const receipt = await runPi(createPi(provider.getModel(), provider.streamSimple), events, {
      toolCalls: denied ? 0 : 1,
      async execute() {
        executed = true;
        if (outcome === "throw") throw new Error("private exception");
        return { isError: true, content: [{ type: "text", text: "private error" }], details: undefined };
      },
    });
    expect(receipt.status).toBe(denied ? "exhausted" : "completed");
    expect(executed).toBe(!denied);
    const [start, end] = events.filter(e => e.kind === "tool");
    expect(start.policy).toBe(denied ? "denied" : "allowed");
    expect(end).toMatchObject({ call: start.call, status: denied ? "denied" : "failed" });
  }
});

test("a thrown provider error closes exactly one failed model call", async () => {
  const provider = createFauxCore({});
  const pi = createPi(provider.getModel(), () => { throw new Error("private provider failure"); });
  const events: Trace[] = [];
  const receipt = await runPi(pi, events, { async execute() { throw new Error("Unexpected write."); } });
  expect(receipt.status).toBe("failed");
  const calls = events.filter(e => e.kind === "model");
  expect(calls.map(e => e.type)).toEqual(["call.start", "call.end"]);
  expect(calls[1]).toMatchObject({ call: calls[0].call, status: "failed" });
});

test("cancellation drains an active tool without starting a follow-up request", async () => {
  const controller = new AbortController();
  const provider = createFauxCore({});
  provider.setResponses([reply(fauxToolCall("write", {}), { stopReason: "toolUse" }), reply("{}")]);
  let calls = 0;
  let finished = false;
  const pi = createPi(provider.getModel(), (...args) => {
    calls++;
    return provider.streamSimple(...args);
  });
  const pending = executePi({ ...harness, tools: [write] }, { ...hooks, signal: controller.signal }, {
    connect: async () => pi, input: {}, schema: obj({}),
    tools: [{
      ...write, label: "Write", async execute() {
        controller.abort(new Error("cancelled"));
        await Bun.sleep(0);
        finished = true;
        return { content: [{ type: "text", text: "ok" }], details: undefined };
      },
    }],
  });
  await expect(pending).rejects.toThrow("cancelled");
  expect(finished).toBe(true);
  await Bun.sleep(0);
  expect(calls).toBe(1);
});

test("aborting a stalled connection rejects immediately and ignores a late Pi", async () => {
  const controller = new AbortController();
  const connection = Promise.withResolvers<Pi>();
  const provider = createFauxCore({});
  const pending = executePi(harness, { ...hooks, signal: controller.signal }, {
    connect: () => connection.promise, input: {}, schema: obj({}),
  });
  controller.abort(new Error("cancelled"));
  await expect(Promise.race([pending, Bun.sleep(100)])).rejects.toThrow("cancelled");
  connection.resolve(createPi(provider.getModel(), provider.streamSimple));
  await Bun.sleep(0);
  expect(provider.state.callCount).toBe(0);
});

test("only a fork passes the supplied conversation to Pi", async () => {
  const provider = createFauxCore({});
  const seen: string[][] = [];
  const request = {
    connect: async () => createPi(provider.getModel(), provider.streamSimple),
    input: { task: "inspect" }, schema: obj({}),
    history: [{ role: "user" as const, content: "parent", timestamp: 1 }],
  };
  for (const context of ["fresh", "fork"] as const) {
    provider.setResponses([({ messages }) => {
      seen.push(messages.flatMap(m => m.role === "user" ? [contentText(m.content)] : []));
      return reply("{}");
    }]);
    await executePi({ ...harness, context }, hooks, request);
  }
  const task = JSON.stringify(request.input);
  expect(seen).toEqual([[task], ["parent", task]]);
});

test("Pi rejects missing history and unsupported context before connecting", async () => {
  const request = { connect, input: {}, schema: {} };
  await expect(executePi({ ...harness, context: "fork" }, hooks, request)).rejects.toThrow("Missing fork history");
  await expect(executePi({ ...harness, context: "session" }, hooks, request)).rejects.toThrow("context");
  await expect(executePi({ ...harness, projection: ["plan"] }, hooks, request)).rejects.toThrow("section");
});

test("a skill reader needs a host grant and cannot open manual skills or paths", async () => {
  const h: Harness = {
    ...harness, tools: [loadSkillTool], skillCatalog: [
      { name: "ids", description: "Account IDs", body: "Keep zeroes.", mode: "available" },
      { name: "audit", description: "Human request", body: "Check logs.", mode: "manual" },
    ],
  };
  const request = { connect, input: {}, schema: obj({}) };
  await expect(executePi(h, hooks, request)).rejects.toThrow("not granted");
  const reader = skillReader(h);
  for (const name of ["audit", "../ids", "missing"]) {
    await expect(reader.execute("id", { name })).rejects.toThrow("Unknown available skill");
  }
  await expect(executePi(h, hooks, { ...request, tools: [reader], manualSkill: "ids" }))
    .rejects.toThrow("Unknown manual skill");

  const provider = createFauxCore({});
  const seen: string[] = [];
  for (const manualSkill of ["audit", undefined]) {
    provider.setResponses([({ messages }) => {
      seen.push(JSON.stringify(messages));
      return reply("{}");
    }]);
    await executePi(h, hooks, { ...request, tools: [reader], manualSkill,
      connect: async () => createPi(provider.getModel(), provider.streamSimple) });
  }
  expect(seen[0]).toContain("Check logs.");
  expect(seen[1]).not.toContain("Check logs.");
  expect(seen.join("")).not.toContain("Keep zeroes.");
});

test("Pi rejects missing, ambiguous or changed host tools before connecting", async () => {
  const pinned = { name: "read", description: "Read a file.", parameters: { type: "object" } };
  const host = { ...pinned, label: "Read", async execute() { throw new Error("Unexpected execution."); } };
  for (const [tools, error] of [
    [[], "not granted"],
    [[host, host], "unique names"],
    [[{ ...host, parameters: { type: "object", additionalProperties: false } }], "parameters mismatch"],
  ] as const) {
    await expect(executePi({ ...harness, tools: [pinned] }, hooks, {
      connect, tools: [...tools], input: {}, schema: {},
    })).rejects.toThrow(error);
  }
});
