import { expect, test } from "bun:test";
import {
  contentText, createAssistantMessageEventStream, createFauxCore, fauxAssistantMessage as reply, fauxThinking, fauxToolCall,
  getCurrentSystemPrompt, getCurrentTools,
} from "@earendil-works/pi-ai";
import { bool, obj } from "@earendil-works/pi-schema";
import { createPi, createWorkflowPi, workflowModels, type History, type Pi } from "./index.ts";

test("Z.AI discovery follows the API key independently of Codex login", async () => {
  const key = process.env.ZAI_API_KEY;
  try {
    delete process.env.ZAI_API_KEY;
    const codex = workflowModels();
    expect(codex.some(m => m.provider === "openai-codex")).toBe(true);
    expect(codex.some(m => m.provider === "zai")).toBe(false);
    await expect(createWorkflowPi("zai/glm-5.4")).rejects.toThrow("ZAI_API_KEY");
    process.env.ZAI_API_KEY = "offline-test";
    expect(workflowModels()).toContainEqual(expect.objectContaining({ provider: "zai", id: "glm-5.4" }));
    expect((await createWorkflowPi("zai/glm-5.4")).structured).toBeFunction();
    await expect(createWorkflowPi("zai/unknown")).rejects.toThrow("Unknown Pi Z.AI model");
    await expect(createWorkflowPi("other/glm-5.4")).rejects.toThrow("Unsupported Pi workflow model");
  } finally {
    if (key === undefined) delete process.env.ZAI_API_KEY;
    else process.env.ZAI_API_KEY = key;
  }
});

test("Z.AI uses chat JSON mode and checks the requested schema locally", async () => {
  const provider = createFauxCore({});
  provider.setResponses([reply("plain"), reply('{"ok":true}'), reply('{"ok":1}'), reply("invalid")]);
  const requests: unknown[] = [];
  const pi = createPi({ ...provider.getModel(), provider: "zai" }, async (model, context, options) => {
    const payload = { model: model.id };
    requests.push({
      system: context.messages[0].content, sessionId: options?.sessionId, transport: options?.transport,
      payload: await options?.onPayload?.(payload, model) ?? payload,
    });
    return provider.streamSimple(model, context, options);
  });
  const request = { systemPrompt: "Check.", input: "Hi", signal: new AbortController().signal, promptCacheKey: "codex-only" };
  const schema = obj({ ok: bool() });
  expect(await pi.text(request)).toBe("plain");
  expect(await pi.structured({ ...request, schema })).toEqual({ ok: true });
  const model = provider.getModel().id;
  expect(requests).toEqual([
    { system: "Check.", transport: "auto", payload: { model } },
    { system: expect.stringContaining(JSON.stringify(schema)), transport: "auto", payload: { model, response_format: { type: "json_object" } } },
  ]);
  await expect(pi.structured({ ...request, schema })).rejects.toThrow("Z.AI output did not match");
  await expect(pi.structured({ ...request, schema })).rejects.toThrow("Z.AI returned invalid JSON");
});

test("a cancelled step never starts a model request", async () => {
  const provider = createFauxCore({});
  const pi = createPi(provider.getModel(), provider.streamSimple);
  const signal = AbortSignal.abort(new Error("cancelled"));
  await expect(pi.text({ systemPrompt: "Answer directly.", input: "Hi", signal }))
    .rejects.toThrow("cancelled");
  expect(provider.state.callCount).toBe(0);
});

test("only structured calls request a schema and preserve the provider's text settings", async () => {
  const provider = createFauxCore({});
  provider.setResponses([reply("yes"), reply('{"ok":true}')]);
  const requests: unknown[] = [];
  const pi = createPi(provider.getModel(), async (model, context, options) => {
    const payload = { text: { verbosity: "low" } };
    requests.push((await options?.onPayload?.(payload, model)) ?? payload);
    return provider.streamSimple(model, context, options);
  });
  const request = { systemPrompt: "Check the input.", input: "Hi", signal: new AbortController().signal };
  const schema = obj({ ok: bool() });
  expect(await pi.text(request)).toBe("yes");
  expect(await pi.structured({ ...request, schema })).toEqual({ ok: true });
  expect(requests).toEqual([
    { text: { verbosity: "low" } },
    { text: { verbosity: "low", format: { type: "json_schema", name: "result", strict: true, schema } } },
  ]);
});

test("other providers keep the structured cache key in the payload only", async () => {
  const provider = createFauxCore({});
  provider.setResponses([reply('{"ok":true}'), reply('{"ok":true}')]);
  const pi = createPi(provider.getModel(), async (model, context, options) => {
    expect(options?.sessionId).toBeUndefined();
    expect(options?.transport).toBe("auto");
    expect(context.messages.filter(m => m.role === "user")).toHaveLength(1);
    expect(context.messages.some(m => m.role === "assistant" || m.role === "toolResult")).toBe(false);
    expect(await options?.onPayload?.({}, model)).toMatchObject({ prompt_cache_key: "same-prefix" });
    return provider.streamSimple(model, context, options);
  });
  for (const input of ["First job", "Second job"]) {
    await pi.structured({ systemPrompt: "Shared", input, schema: obj({ ok: bool() }),
      signal: new AbortController().signal, promptCacheKey: "same-prefix" });
  }
});

test("keyed Codex jobs share a connection and send full independent prompts", async () => {
  const provider = createFauxCore({});
  provider.setResponses([reply('{"ok":true}'), reply('{"ok":true}'), reply('{"ok":true}'), reply("yes")]);
  const calls: unknown[] = [];
  const pi = createPi({ ...provider.getModel(), provider: "openai-codex" }, async (model, context, options) => {
    // Pi derives the body key from sessionId. Preserve its choice, including clamping.
    const payload = await options?.onPayload?.({ prompt_cache_key: "provider-key" }, model);
    if (payload) expect(payload).toMatchObject({ prompt_cache_key: "provider-key" });
    calls.push({
      sessionId: options?.sessionId, transport: options?.transport,
      messages: context.messages.map(({ role, content }) => ({ role, content })),
    });
    return provider.streamSimple(model, context, options);
  });
  const request = { systemPrompt: "Shared", signal: new AbortController().signal };
  const schema = obj({ ok: bool() });
  for (const input of ["First job", "Second job"]) {
    await pi.structured({ ...request, input, schema, promptCacheKey: "same-prefix" });
  }
  await pi.structured({ ...request, input: "Unkeyed", schema });
  await pi.text({ ...request, input: "Plain text", promptCacheKey: "same-prefix" });

  const messages = (text: string) => [
    { role: "system", content: "Shared" },
    { role: "user", content: [{ type: "text", text }] },
  ];
  expect(calls).toEqual([
    { sessionId: "same-prefix", transport: "websocket", messages: messages("First job") },
    { sessionId: "same-prefix", transport: "websocket", messages: messages("Second job") },
    { sessionId: undefined, transport: "auto", messages: messages("Unkeyed") },
    { sessionId: undefined, transport: "auto", messages: messages("Plain text") },
  ]);
});

test("only a batch of explicitly parallel tools can overlap", async () => {
  const provider = createFauxCore({});
  const pi = createPi(provider.getModel(), provider.streamSimple);
  for (const mode of [undefined, "sequential", "parallel"] as const) {
    const events: string[] = [];
    provider.setResponses([
      reply([fauxToolCall("first", {}), fauxToolCall("second", {})], { stopReason: "toolUse" }),
      reply("Done"),
    ]);
    await pi.text({
      systemPrompt: "Check", input: "Both", signal: new AbortController().signal,
      tools: ["first", "second"].map(name => ({
        name, label: name, description: name, parameters: obj({}),
        executionMode: name === "first" ? "parallel" : mode,
        async execute() {
          events.push(name);
          await Promise.resolve();
          events.push(name + " done");
          return { content: [{ type: "text", text: name }], details: undefined };
        },
      })),
    });
    expect(events).toEqual(mode === "parallel"
      ? ["first", "second", "first done", "second done"]
      : ["first", "first done", "second", "second done"]);
  }
});

function collection(read: () => void) {
  return {
    systemPrompt: "Research.", input: "Find evidence.", signal: new AbortController().signal,
    schema: obj({ complete: bool() }),
    tools: [{
      name: "read", label: "Read", description: "Read evidence", parameters: obj({}), executionMode: "parallel" as const,
      async execute() {
        read();
        return { content: [{ type: "text" as const, text: "Evidence" }], details: undefined };
      },
    }],
  };
}

const batch = (count: number) => reply(Array.from({ length: count }, () => fauxToolCall("read", {})), { stopReason: "toolUse" });

test("each Pi reply reports its own measured context including cache, independently of earlier calls", async () => {
  const model = { ...createFauxCore({}).getModel(), contextWindow: 64_000 };
  const first = batch(1);
  first.usage = { ...first.usage, input: 15, output: 5, cacheRead: 180, cacheWrite: 30 };
  const last = reply('{"complete":true}');
  last.usage = { ...last.usage, totalTokens: 310 };
  const responses = [first, last, reply("Unmetered")];
  const pi = createPi(model, () => {
    const stream = createAssistantMessageEventStream();
    const message = responses.shift()!;
    stream.push({ type: "done", reason: message === first ? "toolUse" : "stop", message });
    return stream;
  });
  const snapshots: unknown[] = [];
  await pi.structured({
    ...collection(() => snapshots.push("read")),
    onRequest: () => (_, context) => snapshots.push(context),
  });
  await pi.text({
    systemPrompt: "Answer.", input: "Hi", signal: new AbortController().signal,
    onRequest: () => (_, context) => snapshots.push(context),
  });
  expect(snapshots).toEqual([{ used: 230, size: 64_000 }, "read", { used: 310, size: 64_000 }, undefined]);
});

test("an unknown window or failed provider response leaves context unknown", async () => {
  const provider = createFauxCore({});
  provider.setResponses([reply("Done")]);
  const snapshots: unknown[] = [];
  const request: Parameters<Pi["text"]>[0] = {
    systemPrompt: "Answer.", input: "Hi", signal: new AbortController().signal,
    onRequest: () => (_, context) => snapshots.push(context),
  };
  const model = provider.getModel();
  await createPi({ ...model, contextWindow: 0 }, provider.streamSimple).text(request);
  await expect(createPi(model, provider.streamSimple).text(request)).rejects.toThrow("No more faux responses");
  expect(snapshots).toEqual([undefined, undefined]);
});

test("a soft stop caps a parallel batch and preserves admitted results for a final structured turn", async () => {
  const provider = createFauxCore({});
  provider.setResponses([batch(1), batch(5), reply('{"complete":false}')]);
  const pi = createPi(provider.getModel(), provider.streamSimple);
  const requests: History[] = [];
  const totals: number[] = [];
  let reads = 0;
  const result = await pi.structured({
    ...collection(() => reads++),
    onRequest(messages) { requests.push([...messages]); return reply => { totals.push(reply.usage.totalTokens); }; },
    finishAfterTools({ toolCalls, tokens }) {
      expect(tokens).toBe(totals.reduce((a, b) => a + b, 0));
      if (toolCalls === 3) return "Hand off now.";
    },
  });
  expect(result).toEqual({ complete: false });
  expect(reads).toBe(3);
  expect(requests).toHaveLength(3);
  expect(getCurrentTools(requests[1])).toHaveLength(1);
  expect(getCurrentTools(requests[2])).toEqual([]);
  expect(requests[2].at(-1)).toMatchObject({ role: "user", content: "Hand off now." });
  expect(requests[2].filter(m => m.role === "toolResult").map(m => m.isError))
    .toEqual([false, false, false, true, true, true]);
});

test("a token reserve can end collection exactly between batches, even without usage observers", async () => {
  const provider = createFauxCore({});
  provider.setResponses([batch(1), batch(1), reply('{"complete":true}')]);
  let reads = 0;
  const pi = createPi(provider.getModel(), provider.streamSimple);
  await expect(pi.structured({
    ...collection(() => reads++),
    finishAfterTools: ({ tokens, toolCalls }) => tokens > 0 && toolCalls ? "Finish." : undefined,
  })).rejects.toThrow("tool-free reply");
  expect(reads).toBe(1);
  expect(provider.state.callCount).toBe(2);
});

test("neither cancellation nor hard budget failure permits a final request", async () => {
  for (const cancelled of [true, false]) {
    const provider = createFauxCore({});
    provider.setResponses([batch(1), reply('{"complete":false}')]);
    const pi = createPi(provider.getModel(), provider.streamSimple);
    const controller = new AbortController();
    await expect(pi.structured({
      ...collection(() => controller.abort(new Error("Cancelled"))),
      signal: controller.signal,
      onUsage() { if (!cancelled) throw new Error("Exhausted"); },
      finishAfterTools: ({ toolCalls }) => toolCalls ? "Finish." : undefined,
    })).rejects.toThrow(cancelled ? "Cancelled" : "Exhausted");
    expect(provider.state.callCount).toBe(1);
  }
});

test("a resumed Pi session remembers tool results while the current harness controls execution and schema", async () => {
  const provider = createFauxCore({});
  const lookup = () => reply([fauxThinking("signed block"), fauxToolCall("lookup", {})], { stopReason: "toolUse" });
  provider.setResponses([lookup(), reply('{"ready":true}'), lookup(), reply('{"draft":true}')]);
  let executions = 0;
  let saved = "[]";
  const signal = new AbortController().signal;
  const open = () => ({ messages: JSON.parse(saved) as History, stage(messages: History) { saved = JSON.stringify(messages); } });
  const run = (systemPrompt: string, schema: object) => createPi(
    { ...provider.getModel(), provider: "openai-codex" },
    async (model, context, options) => {
      expect(getCurrentSystemPrompt(context.messages)).toBe(systemPrompt);
      expect(getCurrentTools(context.messages).map(t => t.name)).toEqual(systemPrompt === "Ask" ? ["lookup"] : []);
      expect(options?.transport).toBe("websocket");
      expect(await options?.onPayload?.({}, model)).toMatchObject({ text: { format: { schema } } });
      return provider.streamSimple(model, context, options);
    },
  );
  const ready = obj({ ready: bool() }), draft = obj({ draft: bool() });
  const request = { signal, promptCacheKey: "session" };
  await run("Ask", ready).structured({
    ...request, systemPrompt: "Ask", input: "Check", schema: ready, continuation: open(),
    tools: [{
      name: "lookup", label: "Look up", description: "Fetch evidence", parameters: obj({}),
      async execute() {
        executions++;
        return { content: [{ type: "text", text: "Early evidence" }], details: undefined };
      },
    }],
  });
  let fork: History = [];
  await run("Draft", draft).structured({
    ...request, systemPrompt: "Draft", input: "Proceed", schema: draft, continuation: open(),
    onTurn: (_, snapshot) => { fork = snapshot(); },
  });
  const history = open().messages;
  expect(history.filter(m => m.role === "user").map(m => contentText(m.content))).toEqual(["Check", "Proceed"]);
  expect(history.filter(m => m.role === "toolResult").map(m => m.isError)).toEqual([false, true]);
  expect(executions).toBe(1);
  expect(saved).toContain("Early evidence");
  expect(saved).toContain("signed block");
  expect(JSON.stringify(fork)).not.toContain("signed block");
  expect(fork.some(m => m.role === "system")).toBe(false);
});

test("only a completed structured response can advance a session", async () => {
  const provider = createFauxCore({});
  provider.setResponses([reply("invalid"), reply('{"ok":1}'), reply('{"ok":true}'), reply('{"ok":false}')]);
  const pi = createPi(provider.getModel(), provider.streamSimple);
  const request = { systemPrompt: "Check", input: "Try", schema: obj({ ok: bool() }), signal: new AbortController().signal };
  const continuation = { messages: [] as History, stage(messages: History) { this.messages = messages; } };
  await expect(pi.structured({ ...request, continuation, history: [] })).rejects.toThrow("fork");
  await expect(pi.structured({ ...request, continuation })).rejects.toThrow("invalid JSON");
  await expect(pi.structured({ ...request, continuation })).rejects.toThrow("schema");
  expect(continuation.messages).toHaveLength(0);
  await pi.structured({ ...request, continuation });
  const first = continuation.messages;
  await expect(pi.structured({ ...request, continuation: { ...continuation, messages: first.slice(0, -1) } }))
    .rejects.toThrow("completed Pi session");
  await pi.structured({ ...request, continuation, input: "Reconsider" });
  expect(first.map(m => m.role)).toEqual(["system", "user", "assistant"]);
  expect(continuation.messages.map(m => m.role)).toEqual(["system", "user", "assistant", "user", "assistant"]);
});
