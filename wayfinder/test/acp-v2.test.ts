import { expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { client, ndJsonStream, SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { createFauxCore, fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgent } from "../../lib/acp/index.ts";
import type { HostTools } from "../../lib/host-tools.ts";
import { snapshotArtifact } from "../../lib/artifacts.ts";
import { createPi } from "../../lib/pi.ts";
import type { Trace } from "../../lib/runshape/sdk/index.ts";
import { backend } from "../adapters/acp.ts";
import type { Effort, Job } from "../application/ports.ts";
import { piExecutor } from "../adapters/pi.ts";
import { open } from "../compose.ts";
import { project, spec, tickets } from "./subscriptions.ts";

function connect(app: ReturnType<typeof backend>, decisions: string[]) {
  const input = new TransformStream<Uint8Array>(), output = new TransformStream<Uint8Array>();
  createAgent(app).connect(ndJsonStream(output.writable, input.readable));
  const updates: { sessionId: string; update: SessionUpdate }[] = [];
  let parent: string;
  let idle = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<void>();
  let transcript = "";
  const forms: { message: string; transcript: string; count: number }[] = [];
  const peer = client()
    .onNotification("session/update", ({ params }) => {
      updates.push(params);
      const { sessionId, update } = params;
      if (sessionId === parent && SessionUpdate.isAgentMessageChunk(update) && update.content.type === "text") {
        transcript += update.content.text;
      }
      if (sessionId === parent && SessionUpdate.isStateUpdate(update) && update.state === "idle" && update.stopReason) idle.resolve();
      if (sessionId === parent && SessionUpdate.isStateUpdate(update) && update.state === "idle" &&
          !update.stopReason && Array.isArray(update.background) && !update.background.length) drained.resolve();
    })
    .onRequest("elicitation/create", ({ params }) => {
      forms.push({ message: params.message, transcript, count: updates.length });
      return { action: "accept", content: { decision: decisions.shift()! } };
    })
    .connect(ndJsonStream(input.writable, output.readable));
  const rpc = peer.agent;
  const send = (text: string) => {
    idle = Promise.withResolvers<void>();
    return rpc.request("session/prompt", { sessionId: parent, prompt: [{ type: "text", text }] });
  };
  async function start(cwd: string) {
    await rpc.request("initialize", { protocolVersion: 2, info: { name: "t3-code", version: "test" },
      capabilities: { elicitation: { form: {} } } });
    parent = (await rpc.request("session/new", { cwd })).sessionId;
    return parent;
  }
  return { peer, rpc, start, send, updates, forms, drained: drained.promise, get idle() { return idle.promise; } };
}

test("a map can wait overnight before save starts 17 background lookups in one research session", async () => {
  using p = project();
  const release = Promise.withResolvers<void>();
  const runs: Trace[] = [];
  const questions = Array.from({ length: 17 }, (_, i) => ({
    id: "region-" + i, title: "Region " + i, kind: "research", question: "Which terms apply?", blockedBy: [],
  }));
  const app = backend([{ id: "fixture", name: "Test", images: false }], options => open({
    ...options, dir: p.dir, check: ["true"],
    onTrace(event, detail) {
      if (event.type === "run.start" || event.type === "run.end") runs.push(event);
      options.onTrace(event, detail);
    },
    async executor(job, _instructions, _model, _cwd, _signal, hooks) {
      switch (job.slot) {
        case "interview": return { kind: "wayfinder", text: "Plan cancellation." };
        case "plan": return { kind: "draft", text: "Review the map.", destination: "", notes: "", fog: [], reopen: [],
          questions: [...questions,
            { id: "access", title: "Access", kind: "grilling", question: "Unify the rules?", blockedBy: questions.map(q => q.id) },
            { id: "channel", title: "Channel", kind: "grilling", question: "Web only?", blockedBy: [] }] };
        case "grill": return { kind: "ask", text: "Web only?", followUp: [] };
        case "research":
          await release.promise;
          hooks.tool("read_source", { path: "private" })("completed", "private");
          if (job.question.id === "region-0") return { kind: "blocked", text: "Unknown.", markdown: "", citations: [] };
          return { kind: "found", text: "Paid through expiry.", markdown: "Paid through expiry. [1]", citations: ["subscription.js"] };
        default: throw new Error("Unexpected job " + job.slot);
      }
    },
  }));
  const t3 = connect(app, []);
  try {
    const parent = await t3.start(p.repo);
    await t3.send("Plan cancellation.");
    await t3.idle;
    await t3.send("Yes.");
    await t3.idle;
    const timeline = (id: string) => t3.updates.filter(u => u.sessionId === id).map(u => u.update);
    expect(t3.forms).toEqual([]);
    expect(timeline(parent).at(-1)).toMatchObject({ state: "idle", stopReason: "end_turn" });
    expect(timeline(parent).filter(SessionUpdate.isSubagentUpdate)).toEqual([]);
    expect(timeline(parent).filter(SessionUpdate.isToolCallUpdate).some(u => u.name === "flow.saveMap")).toBe(false);
    const draft = timeline(parent).filter(SessionUpdate.isAgentMessageChunk).at(-1)?.content;
    if (draft?.type !== "text" || typeof draft.text !== "string") throw new Error("Expected a map draft in chat");
    expect(draft.text).toContain("19 open questions");
    expect(draft.text).toContain("Saving can start research");
    expect(draft.text).toContain("`save`");
    expect(draft.text).not.toContain("Region 16");
    const url = new URL(draft.text.match(/\[Review full draft\]\(<(file:[^>]+)>\)/)![1]);
    const full = readFileSync(url, "utf8");
    for (const q of questions) expect(full).toContain(q.title + " (research) · " + q.question);
    expect(full).toContain("Unify the rules?");
    expect(full).toContain("Web only?");
    const draftEnd = runs.at(-1)!;
    expect(draftEnd).toMatchObject({ type: "run.end", status: "continued", checkpoint: expect.any(String) });
    const beforeSave = runs.length;
    // Jump beyond the run deadline on the same open connection.
    const now = performance.now.bind(performance);
    using clock = spyOn(performance, "now").mockImplementation(() => now() + 12 * 60 * 60_000);
    await t3.send("save");
    await t3.idle;
    expect(runs[beforeSave]).toMatchObject({ type: "run.start", previous: draftEnd.run });
    expect(runs[beforeSave].run).not.toBe(draftEnd.run);
    expect(t3.forms).toEqual([]);
    const groups = timeline(parent).filter(SessionUpdate.isSubagentUpdate);
    expect(groups.map(g => g.title)).toEqual(["Research the decision map"]);
    const group = groups[0].sessionId;
    expect(timeline(parent).at(-1)).toMatchObject({ state: "idle", background: [{ sessionId: group }] });
    expect(timeline(parent).filter(SessionUpdate.isAgentMessageChunk).at(-1)).toMatchObject({ content: { text: "Web only?" } });
    const before = timeline(parent).length;
    release.resolve();
    await t3.drained;
    expect(timeline(parent).slice(before)).toEqual([{ sessionUpdate: "state_update", state: "idle", background: [] }]);
    const researchers = timeline(group).filter(SessionUpdate.isSubagentUpdate);
    expect(researchers).toHaveLength(17);
    for (const worker of researchers) {
      expect(timeline(worker.sessionId).filter(SessionUpdate.isToolCallUpdate)[0].title).toContain(worker.title!);
    }
    const updates = timeline(group).filter(SessionUpdate.isToolCallUpdate);
    expect(new Set(updates.map(u => u.toolCallId)).size).toBe(1);
    expect(updates[0].status).toBe("in_progress");
    expect(updates.slice(0, -1).map(u => u.title)).toEqual(
      Array.from({ length: 18 }, (_, i) => `Research · ${i} of 17 finished`));
    expect(updates.at(-1)?.status).toBe("completed");
    expect(timeline(group).at(-2)).toMatchObject({ content: [{ text: expect.stringContaining("16 cited answers · 1 still open") }] });
    expect(JSON.stringify(t3.updates)).not.toContain("private");
    await t3.rpc.request("session/close", { sessionId: parent });
  } finally { release.resolve(); t3.peer.close(); }
});

test("ACP v2 reports each Pi projection on the interview or scout that used it", async () => {
  using p = project();
  const provider = createFauxCore({ models: [{ id: "fixture", reasoning: true }] });
  provider.setResponses([
    reply(fauxToolCall("scout_project", { question: "How is access checked?" }), { stopReason: "toolUse" }),
    reply(JSON.stringify({ kind: "found", unresolved: [], text: "Access lasts until expiry." })),
    reply(JSON.stringify({ kind: "question", text: "Keep that rule?", notes: [], testing: [] })),
  ]);
  const measured: number[] = [];
  const executor = piExecutor(p.repo, async () => createPi({
    ...provider.getModel(), contextWindow: provider.state.callCount === 0 ? 200_000 : 64_000,
  }, provider.streamSimple));
  const app = backend([{ id: "fixture", name: "Test", images: false }], options => open({
    ...options, dir: p.dir, check: ["true"], executor,
    onTrace(event) {
      if (event.type === "turn") measured.push(Number(event.tokens));
      options.onTrace(event);
    },
  }));
  const t3 = connect(app, []);
  try {
    const parent = await t3.start(p.repo);
    await t3.send("Let customers cancel.");
    await t3.idle;
    const child = t3.updates.map(e => e.update).find(SessionUpdate.isSubagentUpdate);
    expect(child).toBeDefined();
    expect(measured).toHaveLength(3);
    expect(t3.updates.flatMap(({ sessionId, update }) =>
      SessionUpdate.isUsageUpdate(update) ? [[sessionId, update.used, update.size]] : []
    )).toEqual([
      [parent, measured[0], 200_000], [child!.sessionId, measured[1], 64_000], [parent, measured[2], 200_000],
    ]);
    await t3.rpc.request("session/close", { sessionId: parent });
  } finally { t3.peer.close(); executor.close(); }
});

test("T3 can inspect a host call and a scout's file reads without receiving their private contents", async () => {
  using p = project();
  const hostTools: HostTools = {
    async search(_query, _signal, matches) {
      matches?.(["t3_thread_read"]);
      return "t3_thread_read · private description";
    },
    async call() { return "private conversation"; },
  };
  const provider = createFauxCore({ models: [{ id: "fixture", reasoning: true }] });
  const use = (name: string, args: Record<string, string>) => reply(fauxToolCall(name, args), { stopReason: "toolUse" });
  provider.setResponses([
    use("search_host_tools", { query: "private query" }),
    use("call_host_tool", { name: "t3_thread_read", arguments: '{"threadId":"private id"}' }),
    use("scout_project", { question: "private question" }),
    use("list", {}),
    use("read", { path: "subscription.js" }),
    reply(JSON.stringify({ kind: "found", text: "private finding", unresolved: [] })),
    reply(JSON.stringify({ kind: "question", text: "Keep the expiry rule?", notes: [], testing: [] })),
  ]);
  const run = piExecutor(p.repo, async () => createPi(provider.getModel(), provider.streamSimple),
    ["true"], [], undefined, undefined, [], hostTools);
  const trace: unknown[] = [];
  const app = backend([{ id: "fixture", name: "Test", images: false }], options => open({
    ...options, dir: p.dir, check: ["true"], executor: run, hostTools,
    onTrace(event, detail) { trace.push(event); options.onTrace(event, detail); },
  }));
  const t3 = connect(app, []);
  try {
    const parent = await t3.start(p.repo);
    await t3.send("Review the discussion and check the project.");
    await t3.idle;
    const child = t3.updates.map(e => e.update).find(SessionUpdate.isSubagentUpdate)!.sessionId;
    const tools = (id: string) => t3.updates.filter(e => e.sessionId === id)
      .map(e => e.update).filter(SessionUpdate.isToolCallUpdate);
    function call(id: string, name: string, result: string) {
      const start = tools(id).find(t => t.name === name)!;
      const end = tools(id).find(t => t.toolCallId === start.toolCallId && t.status === "completed")!;
      expect(end.rawOutput).toContain(result);
      return start;
    }
    call(parent, "search_host_tools", "1 tool · t3_thread_read");
    expect(call(parent, "call_host_tool", "characters returned").title).toContain("t3_thread_read");
    call(child, "list", "subscription.js");
    expect(call(child, "read", "characters returned")).toMatchObject({
      title: "Read subscription.js", kind: "other", rawInput: { path: "subscription.js" },
    });
    expect(JSON.stringify(tools(parent))).not.toContain("subscription.js");
    expect(JSON.stringify(t3.updates)).not.toMatch(/private|export const active/);
    expect(JSON.stringify(trace)).not.toMatch(/private|subscription\.js|t3_thread_read/);
    await t3.rpc.request("session/close", { sessionId: parent });
  } finally { t3.peer.close(); run.close(); }
});

test.each(["flat", "nested"])("ACP v2 keeps both %s workers across conversation, stops explicitly and resumes through both reviews", async layout => {
  using p = project();
  const nested = layout === "nested";
  const started = Promise.withResolvers<void>();
  const check = ["git", "rev-parse", "HEAD"];
  let calls = 0;
  let effort!: Effort;
  const questions: Extract<Job, { slot: "discuss" }>[] = [];
  const thinking = Promise.withResolvers<void>();
  const app = backend([{ id: "fixture", name: "Test", images: false }], options => effort = open({
    ...options, dir: p.dir, check,
    async executor(job, _instructions, _model, cwd, signal, hooks) {
      switch (job.slot) {
        case "interview": return { kind: "spec", text: spec.title };
        case "spec": return spec;
        case "slice": return { tickets: tickets.map(t => ({ ...t, dependsOn: [] })) };
        case "discuss": {
          questions.push(job);
          const question = job.conversation.at(-1)!.text;
          if (question === "hows it goin") return { kind: "present", text: "Show live progress." };
          if (question === "Interrupted question") {
            thinking.resolve();
            await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
            throw signal.reason;
          }
          if (question === "Please change the plan") return { kind: "answer", text: "I changed it." };
          return { kind: "explain", text: "The two tickets have no dependencies." };
        }
        case "implement": {
          // Distinct calls identify a routing mistake even when siblings overlap.
          const finish = hooks.tool(job.ticket.id === "A" ? "list" : "read", { path: "private worker path" });
          if (++calls <= 2) {
            if (calls === 2) started.resolve();
            await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
            // Leave the in-flight tool for the host to close on cancellation.
            throw signal.reason;
          }
          finish("completed", "private worker result");
          writeFileSync(join(cwd!, job.ticket.id + ".md"), job.ticket.title);
          return { kind: "candidate", text: "private worker reply" };
        }
        case "standardsReview": return { summary: "Standards met", findings: [], observations: [] };
        case "specReview": return { summary: "Spec met", findings: [], question: "" };
      }
    },
  }), nested ? { model: "fixture", budget: "standard", nestedWorkers: true } : undefined);

  const decisions = ["confirm", "build"];
  const t3 = connect(app, decisions);
  const { peer, rpc, send, updates, forms } = t3;
  try {
    const parent = await t3.start(p.repo);
    await send(spec.title);
    await t3.idle;
    await started.promise;
    expect(decisions).toEqual([]);
    const timeline = (id: string) => updates.filter(u => u.sessionId === id).map(u => u.update);
    const cards = () => timeline(parent).filter(SessionUpdate.isSubagentUpdate);
    const build = cards()[0].sessionId;
    const workers = () => (nested ? timeline(build).filter(SessionUpdate.isSubagentUpdate) : cards().slice(1)).map(c => c.sessionId);
    const original = workers();
    expect(original).toHaveLength(2);
    const background = (nested ? [build] : [build, ...original]).map(sessionId => ({ sessionId }));
    expect(timeline(parent).at(-1)).toMatchObject({ state: "idle", background });
    await rpc.notify("session/cancel", { sessionId: parent });
    for (const question of ["hows it goin", "/status", "/resume"]) {
      await send(question);
      await t3.idle;
      const text = timeline(parent).filter(SessionUpdate.isAgentMessageChunk).at(-1)?.content;
      if (text?.type !== "text") throw new Error("Expected live status");
      expect(text.text).toContain("0 of 2 tickets integrated");
      for (const ticket of tickets) expect(text.text).toContain(ticket.title);
      expect(timeline(parent).at(-1)).toMatchObject({ state: "idle", background });
      expect(workers()).toEqual(original);
      for (const worker of original) expect(timeline(worker).filter(SessionUpdate.isStateUpdate)).toEqual([]);
      expect(calls).toBe(2);
    }
    expect(questions).toHaveLength(1);
    expect(questions[0].situation).toBe("live");
    const before = effort.state();
    const reply = async (question: string) => {
      await send(question);
      await t3.idle;
      const content = timeline(parent).filter(SessionUpdate.isAgentMessageChunk).at(-1)?.content;
      if (content?.type !== "text") throw new Error("Expected a reply");
      return content.text;
    };
    expect(await reply("Why are both running?")).toBe("The two tickets have no dependencies.");
    expect(questions[1].context).toContain("Parallel ticket limit: 2");
    expect(questions[1].context).not.toContain(spec.body);
    await send("Interrupted question");
    await thinking.promise;
    await rpc.notify("session/cancel", { sessionId: parent });
    await t3.idle;
    expect(timeline(parent).at(-1)).toMatchObject({ state: "idle", stopReason: "cancelled", background });
    expect(await reply("Please change the plan")).toContain("Build running.");
    expect(await reply("Can they land together?")).toContain("no dependencies");
    expect(questions.at(-1)?.conversation.map(m => m.text)).toEqual([
      "Why are both running?", "The two tickets have no dependencies.", "Can they land together?",
    ]);
    expect(effort.state()).toEqual(before);
    expect(workers()).toEqual(original);
    for (const worker of original) expect(timeline(worker).filter(SessionUpdate.isStateUpdate)).toEqual([]);
    expect(calls).toBe(2);
    expect(timeline(parent).filter(SessionUpdate.isToolCallUpdate).some(e => e.name === "flow.liveDiscuss")).toBe(true);
    await send("/pause");
    await t3.idle;
    expect(timeline(parent).filter(SessionUpdate.isAgentMessageChunk).at(-1)?.content)
      .toMatchObject({ text: expect.stringContaining("Pausing") });
    expect(workers()).toEqual(original);
    await send("/stop");
    await t3.idle;
    // Each form is itself visible in T3. Echoing it as chat repeats the scope and commands.
    const { message, transcript: proposal } = forms[1];
    expect(proposal).toBe("");
    expect(forms[0].message).toContain(spec.testing[0].misses);
    expect(message).not.toContain("sha256:");
    expect(message).not.toContain(p.base);
    expect(message).toMatch(/Revision `[a-z]+-[a-z]+(?:-\d+)?`/);
    expect(message).toMatch(/wayfinder\/[a-f0-9-]+/);
    for (const detail of [spec.title, spec.body, spec.testing[0].seam, p.base.slice(0, 10), JSON.stringify(check)]) {
      expect(message).toContain(detail);
    }
    for (const [i, ticket] of tickets.entries()) {
      expect(message).toContain(`${i + 1}. **${ticket.title}**`);
      expect(message).toContain(ticket.body);
    }
    expect(timeline(build).at(-1)).toMatchObject({ state: "idle", stopReason: "cancelled" });
    expect(timeline(parent).at(-1)).toMatchObject({ state: "idle", background: [] });

    await send("/resume");
    await t3.idle;
    await t3.drained;
    const resumed = cards()[nested ? 1 : 3].sessionId;
    expect(resumed).not.toBe(build);
    expect(timeline(resumed).at(-1)).toMatchObject({ state: "idle", stopReason: "end_turn" });
    expect(timeline(parent).at(-1)).toMatchObject({ state: "idle", background: [] });
    expect(timeline(parent).filter(SessionUpdate.isAgentMessage).at(-1)).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("Checks passed") }],
    });
    const builds = new Set([build, resumed]);
    const main = updates.filter(u => builds.has(u.sessionId)).map(u => u.update);
    // Finish the current work before asking. Never announce the next work until the answer.
    const planning = [["flow.interview", "flow.spec"], ["flow.saveSpec", "flow.slice"]];
    for (const [i, expected] of planning.entries()) {
      const before = updates.slice(forms[i - 1]?.count ?? 0, forms[i].count)
        .filter(u => u.sessionId === parent).map(u => u.update).filter(SessionUpdate.isToolCallUpdate);
      const steps = before.filter(u => u.status === "in_progress" && u.name && planning.flat().includes(u.name));
      expect(steps.map(u => u.name)).toEqual(expected);
      for (const step of steps) {
        expect(step.title).toMatch(/\w+ \w+/);
        expect(before.filter(u => u.toolCallId === step.toolCallId).map(u => u.status)).toEqual(["in_progress", "completed"]);
      }
    }
    const names = main.filter(SessionUpdate.isToolCallUpdate).filter(u => u.status === "in_progress").map(u => u.name);
    expect(names).toContain("flow.integrate");
    expect(names).toContain("flow.check");
    for (const name of ["list", "read", "flow.implement"]) expect(names).not.toContain(name);
    const children = updates.map(u => u.update).filter(SessionUpdate.isSubagentUpdate).filter(c => !builds.has(c.sessionId));
    expect(children).toHaveLength(6);
    expect(new Set([parent, ...children.map(c => c.sessionId)]).size).toBe(7);
    expect(children.slice(0, 2).map(c => c.title).sort()).toEqual(children.slice(2, 4).map(c => c.title).sort());
    expect(children.slice(-2).map(c => c.title).sort()).toEqual(["Spec review", "Standards review"]);
    // Both siblings must be announced before either finishes in each phase.
    const phases = updates.flatMap(({ sessionId, update }) => {
      if (SessionUpdate.isSubagentUpdate(update) && !builds.has(update.sessionId)) return ["start"];
      if (sessionId !== parent && !builds.has(sessionId) && SessionUpdate.isStateUpdate(update) && update.state === "idle") return [update.stopReason];
      return [];
    });
    expect(phases).toEqual([
      "start", "start", "cancelled", "cancelled",
      "start", "start", "end_turn", "end_turn",
      "start", "start", "end_turn", "end_turn",
    ]);
    for (const [i, child] of children.entries()) {
      const events = updates.filter(u => u.sessionId === child.sessionId).map(u => u.update);
      expect(child.state?.state).toBe("running");
      const senderSessionId = !nested && i < 4 ? parent : i < 2 ? build : resumed;
      expect(events[0]).toMatchObject({ sessionUpdate: "session_message", senderSessionId });
      const brief = i < 4 ? /fresh.*ticket.*approved spec.*own worktree/ :
        child.title === "Spec review" ? /Independently.*approved spec/ : /Independently.*repository standards/;
      expect(events[0]).toMatchObject({ content: [{ type: "text", text: expect.stringMatching(brief) }] });
      expect(events.at(-1)).toMatchObject({ sessionUpdate: "state_update", state: "idle",
        stopReason: i < 2 ? "cancelled" : "end_turn" });
      if (i < 4) {
        const calls = events.filter(SessionUpdate.isToolCallUpdate);
        const name = child.title?.includes(tickets[0].title) ? "list" : "read";
        expect(calls).toMatchObject([
          { status: "in_progress", name },
          { status: i < 2 ? "cancelled" : "completed", toolCallId: calls[0].toolCallId },
          ...(i < 2 ? [] : [
            { status: "in_progress", name: "flow.verifyCandidate" },
            { status: "completed", toolCallId: calls[2].toolCallId },
          ]),
        ]);
      }
      if (i >= 2) expect(events.at(-2)).toMatchObject({ sessionUpdate: "agent_message" });
    }
    expect(cards()).toHaveLength(nested ? 2 : 6);
    expect(JSON.stringify(updates)).not.toContain("private worker");
    await rpc.request("session/close", { sessionId: parent });
  } finally { peer.close(); }
}, 20_000);

test("a worker decision supersedes an in-flight live explanation in the parent conversation", async () => {
  using p = project();
  const thinking = Promise.withResolvers<void>();
  const question = "Should we reject undo at expiry? I recommend yes because paid access ends then.";
  let cancelled = false;
  const app = backend([{ id: "fixture", name: "Test", images: false }], options => open({
    ...options, dir: p.dir, check: ["true"],
    async executor(job, _instructions, _model, _cwd, signal) {
      switch (job.slot) {
        case "interview": return { kind: "small", text: spec.title, testing: spec.testing };
        case "implement":
          await thinking.promise;
          return { kind: "question", text: question };
        case "discuss":
          thinking.resolve();
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
          cancelled = true;
          return { kind: "explain", text: "Stale reply" };
        default: throw new Error("Unexpected job " + job.slot);
      }
    },
  }));
  const t3 = connect(app, ["build"]);
  try {
    const parent = await t3.start(p.repo);
    await t3.send(spec.title);
    await t3.idle;
    await t3.send("What is the worker doing?");
    await t3.idle;
    await t3.drained;
    expect(cancelled).toBe(true);
    const timeline = () => t3.updates.filter(u => u.sessionId === parent).map(u => u.update);
    expect(timeline().filter(SessionUpdate.isAgentMessage).at(-1)).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining(question) }],
    });
    expect(JSON.stringify(timeline())).not.toContain("Stale reply");
    await t3.send("/status");
    await t3.idle;
    expect(timeline().filter(SessionUpdate.isAgentMessageChunk).at(-1)).toMatchObject({
      content: { type: "text", text: expect.stringContaining(question) },
    });
    await t3.rpc.request("session/close", { sessionId: parent });
  } finally { thinking.resolve(); t3.peer.close(); }
}, 20_000);

test("ACP v2 shows both reviewers inside the implementer's review request and reuses their verdicts", async () => {
  using p = project();
  const app = backend([{ id: "fixture", name: "Test", images: false }], options => open({
    ...options, dir: p.dir, check: ["git", "rev-parse", "HEAD"],
    async executor(job, _instructions, _model, cwd, _signal, hooks, policy) {
      switch (job.slot) {
        case "interview": return { kind: "small", text: spec.title, testing: spec.testing };
        case "implement": {
          writeFileSync(join(cwd!, "change.md"), job.ticket.title);
          const finish = hooks.tool("review_change", {});
          const { spec, standards } = await policy!.reviewChange!();
          finish("completed", { spec, standards });
          return { kind: "candidate", text: "Ready" };
        }
        case "standardsReview": return { summary: "Standards met", findings: [], observations: [] };
        case "specReview": return { summary: "Spec met", findings: [], question: "" };
      }
    },
  }));
  const t3 = connect(app, ["build"]);
  try {
    const parent = await t3.start(p.repo);
    await t3.send(spec.title);
    await t3.idle;
    await t3.drained;
    const { updates } = t3;
    const cards = updates.filter(u => u.sessionId === parent).map(u => u.update).filter(SessionUpdate.isSubagentUpdate);
    expect(cards.map(c => c.title)).toEqual(["Build approved changes", "Implement the agreed change"]);
    const [build, worker] = cards.map(c => c.sessionId);
    const nested = updates.filter(u => u.sessionId === worker).map(u => u.update).filter(SessionUpdate.isSubagentUpdate);
    expect(nested.map(c => c.title).sort()).toEqual(["Spec review", "Standards review"]);
    const reviewers = new Set(nested.map(c => c.sessionId));
    expect(reviewers.size).toBe(2);
    let request: string | undefined;
    const phases = updates.flatMap(({ sessionId, update }) => {
      if (SessionUpdate.isSubagentUpdate(update) && reviewers.has(update.sessionId)) return ["review"];
      if (SessionUpdate.isStateUpdate(update) && update.state === "idle" && update.stopReason === "end_turn") {
        if (reviewers.delete(sessionId)) return ["reviewed"];
        if (sessionId === worker) return ["ready"];
      }
      if (SessionUpdate.isToolCallUpdate(update)) {
        if (sessionId === build && update.name === "flow.integrate") return ["integrate"];
        if (sessionId === worker && update.name === "review_change") request = update.toolCallId;
        if (sessionId === worker && update.toolCallId === request) return [update.status];
      }
      return [];
    });
    expect(phases).toEqual(["in_progress", "review", "review", "reviewed", "reviewed", "completed", "ready", "integrate"]);
    await t3.rpc.request("session/close", { sessionId: parent });
  } finally { t3.peer.close(); }
}, 20_000);

test("a Pi worker passes safe tool details to its T3 child without copying the patch into activity or trace", async () => {
  using p = project();
  const source = join(p.dir, "source");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "LICENSE"), "private fixture terms");
  const artifacts = [{ id: "icons", ticket: "small", ...snapshotArtifact(source) }];
  const check = [process.execPath, "test"];
  const provider = createFauxCore({ models: [{ id: "worker", reasoning: true }] });
  const path = "access.test.ts";
  const content = 'import { test, expect } from "bun:test";\n// private fixture text\ntest("paid access", () => expect(false).toBe(true));\n';
  provider.setResponses([
    reply([
      fauxToolCall("read_artifact", { id: "icons", path: "LICENSE" }),
      fauxToolCall("copy_artifact", { id: "icons", destination: "vendor/icons" }),
      fauxToolCall("write", { path, content }),
      fauxToolCall("test_file", { path }),
      fauxToolCall("edit", { path, before: "expect(false)", after: "expect(true)" }),
      fauxToolCall("check", {}),
    ], { stopReason: "toolUse" }),
    reply('{"kind":"candidate","text":"Ready"}'),
  ]);
  const run = piExecutor(p.repo, async () => createPi(provider.getModel(), provider.streamSimple),
    check, [], undefined, undefined, [], undefined, artifacts);
  const trace: unknown[] = [];
  const app = backend([{ id: "fixture", name: "Test", images: false }], options => open({
    ...options, dir: p.dir, check, artifacts,
    onTrace(event, detail) { trace.push(event); options.onTrace(event, detail); },
    async executor(job, ...args) {
      if (job.slot === "interview") return { kind: "small", text: spec.title, testing: spec.testing };
      if (job.slot === "implement") return run(job, ...args);
      if (job.slot === "specReview") return { summary: "Checked", findings: [], question: "" };
      if (job.slot === "standardsReview") return { summary: "Checked", findings: [], observations: [] };
      throw new Error("Unexpected job");
    },
  }));
  const t3 = connect(app, ["build"]);
  try {
    const parent = await t3.start(p.repo);
    await t3.send(spec.title);
    await t3.idle;
    await t3.drained;
    const worker = t3.updates.filter(u => u.sessionId === parent).map(u => u.update).filter(SessionUpdate.isSubagentUpdate)[1].sessionId;
    const tools = t3.updates.filter(u => u.sessionId === worker).map(u => u.update).filter(SessionUpdate.isToolCallUpdate);
    function call(name: string) {
      const start = tools.find(t => t.name === name)!;
      expect(start).toMatchObject({ status: "in_progress", kind: "other" });
      const end = tools.find(t => t.toolCallId === start.toolCallId && t.status !== "in_progress")!;
      return { start, end };
    }
    expect(call("read_artifact").start.rawInput).toMatchObject({ id: "icons", path: "LICENSE" });
    expect(call("copy_artifact").end.rawOutput).toBe("Copied the complete artifact.");
    expect(call("write").start.rawInput).toEqual({ path });
    expect(call("edit").start.title).toContain(path);
    expect(call("edit").end.rawOutput).toBe("Edited.");
    expect(call("test_file").start.rawInput).toEqual({ command: "bun test ./" + path });
    expect(call("test_file").end.status).toBe("failed");
    expect(call("test_file").end.rawOutput).toContain("1 fail");
    expect(call("check").end.rawOutput).toContain("1 pass");
    expect(JSON.stringify(t3.updates)).not.toContain("private fixture");
    expect(JSON.stringify(t3.updates.filter(u => u.sessionId === parent))).not.toContain(path);
    expect(JSON.stringify(trace)).not.toMatch(/access\.test\.ts|private fixture|Copied the complete artifact/);
    await t3.rpc.request("session/close", { sessionId: parent });
  } finally { t3.peer.close(); run.close(); }
}, 20_000);
