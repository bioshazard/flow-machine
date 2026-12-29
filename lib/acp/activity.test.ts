import { expect, test } from "bun:test";
import { client, ndJsonStream, type SessionNotification } from "@agentclientprotocol/sdk";
import { client as v2, SessionUpdate, type UpdateSessionNotification } from "@agentclientprotocol/sdk/experimental/v2";
import type { Activity, Prompt } from "../agent-session.ts";
import { createAgent } from "./index.ts";

function stream(supportsBackground: boolean) {
  const input = new TransformStream<Uint8Array>(), output = new TransformStream<Uint8Array>();
  createAgent({
    name: "test",
    async open({ emit, background }) {
      expect(background).toBe(supportsBackground);
      return {
        model: "test", models: [{ id: "test", name: "Test", images: false }], history: [], commands: [],
        async setModel() {}, abort() {}, close() {},
        async prompt() {
          const events: Activity[] = [
            { type: "tool", id: "step", name: "lookup", title: "Look up ticket", kind: "read", status: "running",
              input: { ticket: 12 } },
            { type: "context", used: 6_000, size: 8_000 },
            { type: "context", childId: "a", used: 1, size: 8_000 },
            { type: "child", id: "a", title: "Docs", question: "Check docs", status: "running", kind: "search", background: true },
            { type: "child", id: "group", group: true, title: "Research", question: "Check sources", status: "running", kind: "search", background: true },
            { type: "tool", childId: "group", id: "1", title: "Too early", status: "progress" },
            { type: "tool", childId: "group", id: "1", title: "Starting", name: "progress", status: "running" },
            { type: "child", id: "b", parentId: "group", title: "Code", question: "Check code", status: "running", kind: "search", background: false },
            { type: "tool", childId: "b", id: "1", title: "List src", name: "list", kind: "search", status: "running",
              input: { path: "src" } },
            { type: "context", childId: "a", used: 200, size: 4_000 },
            { type: "context", childId: "b", used: 900, size: 2_000 },
            { type: "child", id: "a", status: "joining" },
            { type: "tool", childId: "a", id: "1", title: "Check manual", name: "read", kind: "read", status: "running",
              input: { path: "docs/manual.md" } },
            { type: "tool", childId: "b", id: "1", status: "cancelled" },
            { type: "child", id: "b", status: "cancelled" },
            { type: "tool", childId: "group", id: "1", title: "One cancelled", status: "progress" },
            { type: "tool", childId: "group", id: "1", status: "cancelled" },
            { type: "tool", childId: "group", id: "1", title: "Too late", status: "progress" },
            { type: "child", id: "group", status: "cancelled" },
            { type: "context", childId: "b", used: 950, size: 2_000 },
            { type: "context", childId: "a", used: 350, size: 4_000 },
            { type: "tool", childId: "a", id: "1", status: "completed" },
            { type: "tool", childId: "a", id: "2", title: "Check links", name: "check", kind: "execute", status: "running",
              input: { command: "Check links" } },
            { type: "tool", childId: "a", id: "2", status: "failed", report: "Two broken links" },
            { type: "child", id: "a", status: "completed", report: "Found" },
            { type: "context", used: 500, size: 16_000 },
            { type: "context", used: 0, size: 0 },
            { type: "context", used: 1.5, size: 5 },
            { type: "context", used: 11, size: 10 },
            { type: "tool", id: "step", status: "completed", report: "Open" },
          ];
          events.forEach(emit);
        },
      };
    },
  }).connect(ndJsonStream(output.writable, input.readable));
  return ndJsonStream(input.writable, output.readable);
}

const prompt = [{ type: "text" as const, text: "Start" }];

test.each(["test", "t3-code"])("v1 flattens concurrent tools with worker labels and selected fields for %s", async clientName => {
  const events: SessionNotification[] = [];
  const peer = client().onNotification("session/update", ({ params }) => { events.push(params); }).connect(stream(false));
  try {
    await peer.agent.request("initialize", { protocolVersion: 1, clientInfo: { name: clientName, version: "1" }, clientCapabilities: {} });
    const { sessionId } = await peer.agent.request("session/new", { cwd: process.cwd(), mcpServers: [] });
    await peer.agent.request("session/prompt", { sessionId, prompt });
    expect(events.every(event => event.sessionId === sessionId)).toBe(true);
    const updates = events.map(e => e.update);
    expect(updates).toHaveLength(13); // Menu and six tool pairs. No group, progress or context events.
    const starts = updates.filter(u => u.sessionUpdate === "tool_call");
    const ends = updates.filter(u => u.sessionUpdate === "tool_call_update");
    expect(new Set(starts.map(u => u.toolCallId)).size).toBe(6);
    const kind = (name: string) => clientName === "t3-code" ? "other" : name;
    expect(starts[0]).toMatchObject({ title: "Look up ticket", kind: kind("read"), rawInput: { ticket: 12 } });
    expect(starts.slice(3)).toMatchObject([
      { title: "Code · List src", name: "list", kind: kind("search"), rawInput: { path: "src" } },
      { title: "Docs · Check manual", name: "read", kind: kind("read"), rawInput: { path: "docs/manual.md" } },
      { title: "Docs · Check links", name: "check", kind: kind("execute"), rawInput: { command: "Check links" } },
    ]);
    expect(ends.map(e => e.toolCallId)).toEqual([3, 2, 4, 5, 1, 0].map(i => starts[i].toolCallId));
    expect(ends[0]).toMatchObject({ status: "failed", content: [{ content: { text: "cancelled" } }] });
    expect(ends[3]).toMatchObject({ status: "failed", rawOutput: "Two broken links", content: [{ content: { text: "Two broken links" } }] });
    expect(ends[5]).toMatchObject({ status: "completed", rawOutput: "Open", content: [{ content: { text: "Open" } }] });
  } finally { peer.close(); }
});

test.each(["test", "t3-code"])("v2 routes tool details and context to the active worker in %s", async clientName => {
  const events: UpdateSessionNotification[] = [];
  let sessionId: string;
  const idle = Promise.withResolvers<void>();
  const peer = v2().onNotification("session/update", ({ params }) => {
    events.push(params);
    const { update } = params;
    if (SessionUpdate.isStateUpdate(update) && update.state === "idle" && update.stopReason && params.sessionId === sessionId) {
      idle.resolve();
    }
  }).connect(stream(true));
  try {
    await peer.agent.request("initialize", { protocolVersion: 2, info: { name: clientName, version: "1" }, capabilities: {} });
    ({ sessionId } = await peer.agent.request("session/new", { cwd: process.cwd() }));
    await peer.agent.request("session/prompt", { sessionId, prompt });
    await idle.promise;
    // A smaller parent projection replaces the previous one. A joined child
    // still has its own window until its terminal state.
    expect(events.flatMap(({ sessionId, update }) => {
      if (SessionUpdate.isUsageUpdate(update)) return [[sessionId, update.used, update.size]];
      if (SessionUpdate.isStateUpdate(update) && update.state === "idle" && typeof update.stopReason === "string") {
        return [[sessionId, update.stopReason]];
      }
      return [];
    })).toEqual([
      [sessionId, 6_000, 8_000], ["a", 200, 4_000], ["b", 900, 2_000],
      ["b", "cancelled"], ["group", "cancelled"], ["a", 350, 4_000], ["a", "end_turn"],
      [sessionId, 500, 16_000], [sessionId, "end_turn"],
    ]);
    expect(events.flatMap(({ sessionId, update }) =>
      SessionUpdate.isSubagentUpdate(update) ? [[sessionId, update.sessionId]] : []
    )).toEqual([[sessionId, "a"], [sessionId, "group"], ["group", "b"]]);
    expect(events.find(e => e.sessionId === "b")?.update).toMatchObject({
      sessionUpdate: "session_message", senderSessionId: "group",
    });
    const docs = { type: "subagent", sessionId: "a" }, group = { type: "subagent", sessionId: "group" };
    expect(events.flatMap(({ sessionId: id, update }) =>
      id === sessionId && SessionUpdate.isStateUpdate(update) ? [update.background] : []
    )).toEqual([[], [docs], [docs, group], [group], [], []]);
    const tools = events.filter(e => e.update.sessionUpdate === "tool_call_update");
    expect(tools).toMatchObject([
      { sessionId, update: { toolCallId: "step", status: "in_progress", title: "Look up ticket", kind: clientName === "t3-code" ? "other" : "read",
        rawInput: { ticket: 12 } } },
      { sessionId: "group", update: { toolCallId: "1", status: "in_progress", name: "progress", title: "Starting" } },
      { sessionId: "b", update: { toolCallId: "1", status: "in_progress", kind: clientName === "t3-code" ? "other" : "search", name: "list",
        title: "List src", rawInput: { path: "src" } } },
      { sessionId: "a", update: { toolCallId: "1", status: "in_progress", kind: clientName === "t3-code" ? "other" : "read", name: "read", title: "Check manual",
        rawInput: { path: "docs/manual.md" } } },
      { sessionId: "b", update: { toolCallId: "1", status: "cancelled" } },
      { sessionId: "group", update: { toolCallId: "1", title: "One cancelled" } },
      { sessionId: "group", update: { toolCallId: "1", status: "cancelled" } },
      { sessionId: "a", update: { toolCallId: "1", status: "completed" } },
      { sessionId: "a", update: { toolCallId: "2", status: "in_progress", kind: clientName === "t3-code" ? "other" : "execute", title: "Check links",
        rawInput: { command: "Check links" } } },
      { sessionId: "a", update: { toolCallId: "2", status: "failed", rawOutput: "Two broken links",
        content: [{ type: "content", content: { type: "text", text: "Two broken links" } }] } },
      { sessionId, update: { toolCallId: "step", status: "completed", rawOutput: "Open" } },
    ]);
    expect(tools[5].update).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "1", title: "One cancelled" });
    expect(JSON.stringify(events.filter(e => e.sessionId !== "a"))).not.toMatch(/Two broken links|manual\.md/);
  } finally { peer.close(); }
});

test.each(["nested", "sibling"])("v2 keeps %s workers live across foreground cancellation and drains them on close", async layout => {
  const siblings = layout === "sibling";
  const input = new TransformStream<Uint8Array>(), output = new TransformStream<Uint8Array>();
  const events: UpdateSessionNotification[] = [];
  const idle = Promise.withResolvers<void>(), cancelled = Promise.withResolvers<void>(), asking = Promise.withResolvers<void>();
  const aborts: unknown[] = [];
  let post: (event: Activity) => void, first: Prompt;
  createAgent({
    name: "test",
    async open({ emit }) {
      post = emit;
      return {
        model: "test", models: [{ id: "test", name: "Test", images: false }], history: [], commands: [],
        async setModel() {},
        abort(scope) { aborts.push(scope); },
        async prompt(turn) {
          if (!first) {
            first = turn;
            emit({ type: "child", id: "job", title: "Build", question: "Run", kind: "other", status: "running", background: true });
            return;
          }
          turn.write("Current");
          first.write("Stale");
          await first.choose!("Stale?", [{ value: "yes", label: "Yes" }]);
          asking.resolve();
          await new Promise<void>(done => turn.signal.addEventListener("abort", () => done(), { once: true }));
        },
        async close() {
          await Promise.resolve();
          emit({ type: "tool", childId: "worker", id: "check", status: "cancelled" });
          emit({ type: "child", id: "worker", status: "cancelled" });
          emit({ type: "child", id: "job", status: "cancelled" });
        },
      };
    },
  }).connect(ndJsonStream(output.writable, input.readable));
  let sessionId: string, forms = 0;
  const peer = v2()
    .onRequest("elicitation/create", () => { forms++; return { action: "decline" }; })
    .onNotification("session/update", ({ params }) => {
      events.push(params);
      const { update } = params;
      if (params.sessionId !== sessionId || !SessionUpdate.isStateUpdate(update) || update.state !== "idle") return;
      if (update.stopReason === "end_turn") idle.resolve();
      if (update.stopReason === "cancelled") cancelled.resolve();
    }).connect(ndJsonStream(input.writable, output.readable));
  try {
    await peer.agent.request("initialize", { protocolVersion: 2, info: { name: siblings ? "t3-code" : "test", version: "1" },
      capabilities: { elicitation: { form: {} } } });
    ({ sessionId } = await peer.agent.request("session/new", { cwd: process.cwd() }));
    await peer.agent.request("session/prompt", { sessionId, prompt });
    await idle.promise;
    function start(id: string) {
      post({ type: "child", id, parentId: siblings ? undefined : "job", title: id, question: "Check", status: "running",
        kind: "other", background: siblings });
      post({ type: "tool", childId: id, id: "check", status: "running", title: "Testing" });
    }
    function finish(id: string) {
      post({ type: "tool", childId: id, id: "check", status: "completed" });
      post({ type: "child", id, status: "completed", report: "Passed" });
    }
    start("worker");
    await peer.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Status?" }] });
    await asking.promise;
    start("peer");
    await peer.agent.notify("session/cancel", { sessionId });
    await cancelled.promise;
    finish("peer");
    start("next");
    finish("next");
    post!({ type: "tool", childId: "worker", id: "check", status: "progress", title: "Still testing" });
    await peer.agent.request("session/close", { sessionId });
    expect(aborts).toEqual([{ background: false }]);
    expect(forms).toBe(0);
    expect(events.filter(e => e.update.sessionUpdate === "agent_message_chunk")).toMatchObject([
      { sessionId, update: { content: { text: "Current" } } },
    ]);
    const owner = siblings ? sessionId : "job";
    expect(events.flatMap(({ sessionId, update }) =>
      SessionUpdate.isSubagentUpdate(update) ? [[sessionId, update.sessionId]] : []
    )).toEqual([[sessionId, "job"], [owner, "worker"], [owner, "peer"], [owner, "next"]]);
    expect(events.flatMap(({ sessionId: id, update }) => {
      if (id !== sessionId || !SessionUpdate.isStateUpdate(update)) return [];
      if (!Array.isArray(update.background)) throw new Error("Missing background snapshot");
      return [[update.state === "idle" ? update.stopReason ?? "idle" : update.state,
        ...update.background.map(work => work.type === "subagent" && work.sessionId)]];
    })).toEqual(siblings ? [
      ["running"], ["running", "job"], ["end_turn", "job"],
      ["idle", "job", "worker"], ["running", "job", "worker"], ["running", "job", "worker", "peer"],
      ["cancelled", "job", "worker", "peer"], ["idle", "job", "worker"],
      ["idle", "job", "worker", "next"], ["idle", "job", "worker"], ["idle", "job"], ["idle"],
    ] : [
      ["running"], ["running", "job"], ["end_turn", "job"], ["running", "job"], ["cancelled", "job"], ["idle"],
    ]);
    // All workers use the same local tool ID. Each tool settles before its worker.
    expect(events.flatMap(({ sessionId: id, update }) => {
      if (SessionUpdate.isToolCallUpdate(update)) return [[id, update.toolCallId, update.status ?? update.title]];
      if (id !== sessionId && SessionUpdate.isStateUpdate(update) && update.state === "idle") return [[id, update.stopReason]];
      return [];
    })).toEqual([
      ["worker", "check", "in_progress"], ["peer", "check", "in_progress"],
      ["peer", "check", "completed"], ["peer", "end_turn"],
      ["next", "check", "in_progress"], ["next", "check", "completed"], ["next", "end_turn"],
      ["worker", "check", "Still testing"], ["worker", "check", "cancelled"], ["worker", "cancelled"], ["job", "cancelled"],
    ]);
    expect(events.at(-1)).toMatchObject({ sessionId, update: { state: "idle", background: [] } });
  } finally { peer.close(); }
});
