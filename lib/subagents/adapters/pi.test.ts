import { expect, test } from "bun:test";
import {
  contentText, createFauxCore, fauxAssistantMessage as reply, fauxThinking, fauxToolCall,
  getCurrentTools, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { createPi } from "../../pi.ts";
import { createSubagents, type Workspaces } from "../runtime.ts";
import { piExecutor, subagentTool } from "./pi.ts";

const workspaces: Workspaces<string, never> = {
  modes: ["memory", "transaction"],
  resolve: (profile, requested) => requested ?? (profile.writes ? "transaction" : "memory"),
  async open(mode) { return { workspace: mode, finish: async () => undefined }; },
};
const schema = obj({ summary: str() });

test("Pi forks completed conversation only, uses child tools and returns ordered results", async () => {
  const parent = createFauxCore({});
  const children = createFauxCore({});
  const seen: TranscriptContext[] = [];
  const capture = (context: TranscriptContext) => {
    seen.push(context);
    return reply('{"summary":"ready"}');
  };
  children.setResponses([capture, capture]);
  const models: (string | undefined)[] = [];
  const runtime = createSubagents({
    profiles: {
      scout: {
        description: "inspect", systemPrompt: "child instructions", model: "child-model",
        outputSchema: schema,
        tools: (where: string) => [{
          name: "inspect", label: "Inspect", description: "inspect " + where, parameters: obj({}),
          async execute() { return { content: [], details: undefined }; },
        }],
      },
    },
    workspaces,
    execute: piExecutor<string>(async model => {
      models.push(model);
      return createPi(children.getModel(), children.streamSimple);
    }),
  });
  let results: unknown;
  parent.setResponses([
    reply([fauxThinking("private reasoning"), fauxToolCall("lookup", {})], { stopReason: "toolUse" }),
    reply(fauxToolCall("subagent", { tasks: [
      { agent: "scout", task: "forked question", context: "fork" },
      { agent: "unknown", task: "invalid" },
      { agent: "scout", task: "fresh question" },
    ] }), { stopReason: "toolUse" }),
    context => {
      const last = context.messages.at(-1);
      if (last?.role === "toolResult") results = JSON.parse(contentText(last.content));
      return reply("done");
    },
  ]);
  const answer = await createPi(parent.getModel(), parent.streamSimple).text({
    input: "original question", systemPrompt: "parent instructions", signal: new AbortController().signal,
    tools: snapshot => [{
      name: "lookup", label: "Lookup", description: "parent only", parameters: obj({}),
      async execute() {
        return { content: [{ type: "text", text: "visible answer" }], details: { hidden: "internal detail" } };
      },
    }, subagentTool(runtime, snapshot)],
  });
  expect(answer).toBe("done");
  expect(models).toEqual(["child-model", "child-model"]);
  expect(results).toMatchObject([
    { status: "succeeded", output: { summary: "ready" } },
    { status: "failed", agent: "unknown" },
    { status: "succeeded", output: { summary: "ready" } },
  ]);
  expect(seen).toHaveLength(2);
  for (const context of seen) {
    expect(getCurrentTools(context.messages).map(t => t.name)).toEqual(["inspect"]);
    const transcript = JSON.stringify(context.messages);
    expect(transcript).toContain("child instructions");
    expect(transcript).not.toMatch(/parent instructions|private reasoning|internal detail|subagent/);
    if (transcript.includes("forked question")) {
      expect(transcript).toContain("original question");
      expect(transcript).toContain("visible answer");
      expect(transcript).toContain("lookup");
    } else {
      expect(transcript).toContain("fresh question");
      expect(transcript).not.toMatch(/original question|visible answer|lookup/);
    }
  }
});

test("host task overrides select the model and enforce structured output", async () => {
  const provider = createFauxCore({});
  provider.setResponses([reply("plain"), reply('{"wrong":true}')]);
  const models: (string | undefined)[] = [];
  const runtime = createSubagents({
    profiles: { writer: { description: "write prose", systemPrompt: "compose" } },
    workspaces,
    execute: piExecutor<string>(async model => {
      models.push(model);
      return createPi(provider.getModel(), provider.streamSimple);
    }),
  });
  const request = { agent: "writer", task: "compose" };
  expect(await runtime.spawn(request)).toMatchObject({ status: "succeeded", output: "plain" });
  expect(await runtime.spawn({ ...request, model: "other", outputSchema: schema }))
    .toMatchObject({ status: "failed", error: "Codex output did not match the result schema." });
  expect(models).toEqual([undefined, "other"]);
});

test("a child can steer the next parent turn and queue a later follow-up", async () => {
  const parent = createFauxCore({});
  const child = createFauxCore({});
  const usage: string[] = [];
  const runtime = createSubagents({
    profiles: { scout: { description: "inspect", systemPrompt: "inspect" } }, workspaces,
    execute: piExecutor<string>(async () => createPi(child.getModel(), child.streamSimple), id => usage.push(id)),
  });
  const call = (delivery: string, message: string) =>
    reply(fauxToolCall("report_parent", { message, delivery }), { stopReason: "toolUse" });
  child.setResponses([call("queue", "later"), call("steer", "urgent"), reply("finished")]);
  const turns: string[] = [];
  parent.setResponses([
    reply(fauxToolCall("subagent", { tasks: [{ agent: "scout", task: "look" }] }), { stopReason: "toolUse" }),
    context => { turns.push(JSON.stringify(context.messages)); return reply("first"); },
    context => { turns.push(JSON.stringify(context.messages)); return reply("second"); },
  ]);
  const answer = await createPi(parent.getModel(), parent.streamSimple).text({
    input: "go", systemPrompt: "coordinate", signal: new AbortController().signal,
    tools: (snapshot, inbox) => [subagentTool(runtime, snapshot, inbox)],
  });
  expect(answer).toBe("second");
  expect(usage).toHaveLength(3);
  expect(turns[0]).toContain(usage[0]);
  expect(turns[0]).toContain("urgent");
  expect(turns[0]).not.toContain("later");
  expect(turns[1]).toContain("later");
});

test("an idle parent wakes for a background report before the child's final result", async () => {
  const parent = createFauxCore({});
  const idle = Promise.withResolvers<void>();
  const acknowledged = Promise.withResolvers<void>();
  const runtime = createSubagents({
    profiles: { scout: { description: "inspect" } }, workspaces,
    async execute({ report }) {
      await idle.promise;
      report!({ delivery: "steer", message: "halfway" });
      await acknowledged.promise;
      return "all done";
    },
  });
  const turns: string[] = [];
  parent.setResponses([
    reply(fauxToolCall("subagent", { background: true, tasks: [{ agent: "scout", task: "look" }] }), { stopReason: "toolUse" }),
    context => {
      turns.push(JSON.stringify(context.messages.at(-1)));
      setTimeout(() => idle.resolve(), 10);
      return reply("working independently");
    },
    context => {
      turns.push(JSON.stringify(context.messages.at(-1)));
      acknowledged.resolve();
      return reply("heard you");
    },
    context => { turns.push(JSON.stringify(context.messages.at(-1))); return reply("final"); },
  ]);
  const answer = await createPi(parent.getModel(), parent.streamSimple).text({
    input: "go", systemPrompt: "coordinate", signal: new AbortController().signal,
    tools: (snapshot, inbox) => [subagentTool(runtime, snapshot, inbox)],
  });
  expect(answer).toBe("final");
  expect(turns[0]).toContain("scout");
  expect(turns[0]).not.toContain("all done");
  expect(turns[1]).toContain("halfway");
  expect(turns[2]).toContain("all done");
});

test("parent cancellation waits for background child cleanup and suppresses late reports", async () => {
  const parent = createFauxCore({});
  const controller = new AbortController();
  let released = false;
  let late = "";
  const runtime = createSubagents({
    profiles: { scout: { description: "inspect" } },
    workspaces: { ...workspaces, async open() {
      return { workspace: "test", async finish() { await Bun.sleep(5); released = true; } };
    } },
    async execute({ signal, report }) {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      try { report!({ delivery: "queue", message: "too late" }); } catch { late = "blocked"; }
    },
  });
  parent.setResponses([
    reply(fauxToolCall("subagent", { background: true, tasks: [{ agent: "scout", task: "look" }] }), { stopReason: "toolUse" }),
    () => { setTimeout(() => controller.abort(), 10); return reply("idle"); },
  ]);
  await expect(createPi(parent.getModel(), parent.streamSimple).text({
    input: "go", systemPrompt: "coordinate", signal: controller.signal,
    tools: (snapshot, inbox) => [subagentTool(runtime, snapshot, inbox)],
  })).rejects.toThrow();
  expect(released).toBe(true);
  expect(late).toBe("blocked");
});

test("a failed background worker returns its handoff to the parent exactly once", async () => {
  const parent = createFauxCore({});
  const runtime = createSubagents({
    profiles: { worker: { description: "edit" } },
    workspaces: { ...workspaces, async open() {
      return { workspace: "", finish: async () => "partial.patch" };
    } },
    async execute() { throw new Error("incomplete"); },
  });
  let transcript = "";
  parent.setResponses([
    reply(fauxToolCall("subagent", { background: true, tasks: [{ agent: "worker", task: "try" }] }), { stopReason: "toolUse" }),
    reply("waiting"),
    context => { transcript = JSON.stringify(context.messages); return reply("failure acknowledged"); },
  ]);
  const answer = await createPi(parent.getModel(), parent.streamSimple).text({
    input: "go", systemPrompt: "coordinate", signal: new AbortController().signal,
    tools: (snapshot, inbox) => [subagentTool(runtime, snapshot, inbox)],
  });
  expect(answer).toBe("failure acknowledged");
  expect(transcript).toContain("incomplete");
  expect(transcript.match(/partial\.patch/g)).toHaveLength(1);
});
