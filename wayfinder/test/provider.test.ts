import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { client, ndJsonStream, type SessionUpdate } from "@agentclientprotocol/sdk";
import { contentText, createFauxCore, fauxAssistantMessage as reply, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { createPi } from "../../lib/index.ts";
import type { Activity } from "../../lib/agent-session.ts";
import { createAgent } from "../../lib/acp/index.ts";
import { measureTrace } from "../../lib/runshape/eval/index.ts";
import { backend } from "../adapters/acp.ts";
import { piExecutor } from "../adapters/pi.ts";
import { open, workflowModel } from "../compose.ts";
import type { Job } from "../domain/contracts.ts";
import { project, spec, tickets } from "./subscriptions.ts";

test("Workflow models selects a budget before the first prompt, independently of model overrides", async () => {
  using p = project();
  const models = [workflowModel, "override"].map(id => ({ id, name: id, images: false }));
  const opened: (string | undefined)[] = [];
  const provider = backend(models, ({ budget, ...options }) => {
    opened.push(budget);
    return open({ ...options, dir: p.dir, check: ["true"], tuning: { budget },
      async executor() { throw new Error("Inspecting the budget should never invoke a model."); } });
  }, { model: workflowModel, budget: "standard" });
  const signal = new AbortController().signal;
  const connect = (id: string, resume = false) => provider.open({ id, cwd: p.repo, resume, signal, emit() {} });
  const first = await connect("first");
  const other = await connect("other");
  try {
    await expect(first.setEffort!("unlimited")).rejects.toThrow();
    await first.setEffort!("generous");
    await first.setModel("override");
    expect(first.effort).toBeUndefined();
    await expect(first.setEffort!("standard")).rejects.toThrow();
    await first.setModel(workflowModel);
    expect(first.effort).toMatchObject({ current: "generous", locked: false });
    expect(other.effort?.current).toBe("standard");
    expect(opened).toEqual([]);
    await first.prompt({ input: "/access", images: [], signal, write() {} });
    await first.setEffort!("generous");
    await expect(first.setEffort!("standard")).rejects.toThrow("pinned");
    await other.setEffort!("generous");
    await other.setModel("override");
    await other.prompt({ input: "/access", images: [], signal, write() {} });
    expect(opened).toEqual(["generous", undefined]);
    await other.setModel(workflowModel);
    expect(other.effort).toMatchObject({ current: "standard", locked: true });
  } finally { await first.close(); await other.close(); }
  const resumed = await connect("first", true);
  try {
    expect(resumed.effort).toMatchObject({ current: "generous", locked: true });
    expect(resumed.effort?.options.map(o => o.id)).toEqual(["standard", "generous"]);
    await resumed.setEffort!("generous");
    await expect(resumed.setEffort!("standard")).rejects.toThrow("pinned");
  } finally { await resumed.close(); }
});

test("the live interview announces each scout before it starts and keeps its private queries and results out of ACP", async () => {
  using p = project();
  const events: Activity[] = [];
  const app = backend([{ id: workflowModel, name: "Workflow", images: false }], options => open({
    ...options, dir: p.dir, check: ["true"],
    context: [{ id: "web", description: "Public pages", async read() { return ""; } }],
    async executor(job, _prompt, _model, _cwd, signal, hooks, policy) {
      if (job.slot === "scout") {
        expect(events.at(-1)).toMatchObject({ type: "child", status: "running", kind: "search", background: false,
          title: job.source ? "Check the public web" : "Check project files" });
        const finish = hooks.tool(job.source ? "read_context" : "list", { query: "Private reference" });
        expect(events.at(-1)).toMatchObject({ type: "tool", status: "running" });
        finish(job.source ? "completed" : "failed", "Private response");
        return { kind: job.source ? "found" : "blocked", unresolved: [], text: "Private details" };
      }
      expect(events.at(-1)).toMatchObject({ type: "tool", name: "flow.interview", status: "running" });
      const question = "Private question";
      const local = hooks.tool("scout_project", { question });
      local("completed", await policy!.scout!(question, signal));
      const remote = hooks.tool("scout_source", { question, source: "web" });
      remote("completed", await policy!.scout!(question, signal, "web"));
      return { kind: "question", text: "Ready to proceed?", notes: [], testing: [] };
    },
  }));
  const signal = new AbortController().signal;
  const session = await app.open({ id: "scouts", cwd: p.repo, signal, resume: false, emit: e => events.push(e) });
  try {
    await session.prompt({ input: "Check the docs", images: [], signal, write() {} });
    const scouts = events.filter(e => e.type === "child" && e.status === "running");
    expect(new Set(scouts.map(e => e.id)).size).toBe(2);
    for (const [index, scout] of scouts.entries()) {
      const offset = events.indexOf(scout);
      const start = events[offset + 1];
      if (start.type !== "tool") throw new Error("Missing scout tool start.");
      expect(start).toMatchObject({ type: "tool", childId: scout.id, status: "running", name: index ? "read_context" : "list" });
      expect(events[offset + 2]).toMatchObject({ type: "tool", childId: scout.id, id: start.id,
        status: index ? "completed" : "failed" });
      expect(events[offset + 3]).toMatchObject({ type: "child", id: scout.id, status: "completed",
        report: expect.stringContaining(index ? "Found evidence" : "Could not verify") });
    }
    const names = events.flatMap(e => e.type === "tool" && e.status === "running" ? [e.name] : []);
    expect(names).not.toContain("scout_project");
    expect(names).not.toContain("scout_source");
    expect(names).not.toContain("flow.scout");
    expect(JSON.stringify(events)).not.toContain("Private");
  } finally { await session.close(); }
});

test("ACP v1 shows Pi workers and reviews as tool calls on the approved build", async () => {
  using p = project();
  const check = [process.execPath, "check.js"];
  const provider = createFauxCore({ models: [{ id: "faux-1", reasoning: true }] });
  const path = "subscription.js";
  const cancel = "export const cancel = s => ({ ...s, renew: false });";
  const undo = "export const undo = (s, now) => ({ ...s, renew: now < s.paidUntil });";
  const edit = (before: string, line: string) => reply(fauxToolCall("edit", {
    path, before, after: before + "\n" + line,
  }), { stopReason: "toolUse" });
  const answer = (value: object) => reply(JSON.stringify(value));
  // Requests can reach the provider in either order.
  const review: FauxResponseFactory = ({ messages }) => {
    const last = messages.at(-1);
    if (last?.role !== "user") throw new Error("Expected a review job");
    const job: Job = JSON.parse(contentText(last.content));
    if (job.slot === "standardsReview") {
      return answer({ findings: [], observations: ["Consider a shared predicate."], summary: "No written rules." });
    }
    if (job.slot === "specReview") return answer({ findings: [], question: "", summary: "Both criteria verified." });
    throw new Error("Unexpected job " + job.slot);
  };
  provider.setResponses([
    answer({ kind: "spec", text: "Cancel with undo until expiry.", testing: [], notes: [] }), answer(spec), answer({ tickets }),
    edit(p.git("show", "HEAD:" + path), cancel), answer({ kind: "candidate", text: "Scheduled." }),
    edit(cancel, undo), answer({ kind: "candidate", text: "Undo added." }),
    review, review, answer({ kind: "unchanged", text: "The two conditions represent different policies." }),
  ]);
  const jobs: Job[] = [];
  const resolved: string[] = [];
  const effort: (string | undefined)[] = [];
  const executor = piExecutor(p.repo, async id => createPi(provider.getModel(), (model, context, options) => {
    const last = context.messages.at(-1);
    if (last?.role === "user") {
      jobs.push(JSON.parse(contentText(last.content)));
      resolved.push(id);
      effort.push(options?.reasoning);
    }
    return provider.streamSimple(model, context, options);
  }), check);
  const app = backend([{ id: workflowModel, name: "Workflow models", images: false }],
    options => open({ ...options, dir: p.dir, check, executor }));
  const input = new TransformStream<Uint8Array>(), replies = new TransformStream<Uint8Array>();
  createAgent(app).connect(ndJsonStream(replies.writable, input.readable));
  const updates: SessionUpdate[] = [];
  let output = "";
  let approval = "", proposal = "", delivered = "";
  const peer = client()
    .onNotification("session/update", ({ params: { update } }) => {
      updates.push(update);
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") output += update.content.text;
    })
    .onRequest("elicitation/create", ({ params }) => {
      if (jobs.length === 2) {
        expect(jobs.map(job => job.slot)).toEqual(["interview", "spec"]);
        for (const detail of Object.values(spec.testing[0])) expect(params.message).toContain(detail);
        return { action: "accept", content: { decision: "confirm" } };
      }
      approval = params.message;
      proposal = output;
      expect(jobs.map(job => job.slot)).toEqual(["interview", "spec", "slice"]);
      return { action: "accept", content: { decision: "build" } };
    })
    .connect(ndJsonStream(input.writable, replies.readable));
  try {
    await peer.agent.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
    const { sessionId } = await peer.agent.request("session/new", { cwd: p.repo, mcpServers: [] });
    const prompt = [{ type: "text" as const, text: "Schedule cancellation and allow undo before expiry. Just a plan for now." }];
    await peer.agent.request("session/prompt", { sessionId, prompt });
    delivered = output;
    output = "";
    await peer.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "/reviews" }] });
    await peer.agent.request("session/close", { sessionId });
  } finally { peer.close(); }
  const started = updates.filter(u => u.sessionUpdate === "tool_call");
  const ended = updates.filter(u => u.sessionUpdate === "tool_call_update");
  const workers = started.filter(u => u.rawInput && typeof u.rawInput === "object" && "question" in u.rawInput);
  expect(workers).toHaveLength(5);
  const edits = started.filter(u => u.name === "edit");
  expect(edits).toHaveLength(2);
  for (const [i, edit] of edits.entries()) {
    expect(edit.title).toContain(tickets[i].title);
    expect(edit.kind).toBe("edit");
    expect(edit.rawInput).toEqual({ path });
    expect(ended.find(u => u.toolCallId === edit.toolCallId)?.rawOutput).toBe("Edited.");
  }
  expect(JSON.stringify(started)).not.toContain(cancel);
  expect(new Set(started.map(u => u.toolCallId)).size).toBe(started.length);
  expect(ended.map(u => u.toolCallId).sort()).toEqual(started.map(u => u.toolCallId).sort());
  expect(ended.every(u => u.status === "completed")).toBe(true);
  expect(delivered).toContain("/reviews");
  expect(delivered).toContain("The two conditions represent different policies.");
  expect(delivered).not.toContain("## Standards");
  expect(delivered).not.toContain("## Spec");
  expect(delivered).not.toContain("subscription checks passed");
  expect(output).toContain("## Standards");
  expect(output).toContain("No written rules.");
  expect(output).toContain("Consider a shared predicate.");
  expect(output).toContain("## Spec");
  expect(output).toContain("Both criteria verified.");
  const [databasePath] = new Bun.Glob("flow-machine/wayfinder/*/efforts.sqlite").scanSync({ cwd: p.dir, absolute: true });
  using db = new Database(databasePath, { readonly: true });
  const events = db.query<{ event: string }, []>("SELECT event FROM trace ORDER BY seq").all();
  const measured = measureTrace(events.map(row => JSON.parse(row.event)));
  expect(measured.calls).toBe(provider.state.callCount);
  expect(measured.jobs.map(j => j.slot)).toEqual([
    "interview", "spec", "slice", "implement", "implement", "standardsReview", "specReview", "implement",
  ]);
  const astra = "gpt-6.3-astra", sol = "gpt-6.2-sol";
  expect(resolved).toEqual([astra, astra, astra, sol, sol, astra, astra, sol]);
  expect(effort).toEqual(["medium", "high", "high", "medium", "medium", "high", "high", "medium"]);
  const starts = events.map(row => JSON.parse(row.event)).filter(e => e.type === "harness.start");
  expect(starts.map(e => e.model)).toEqual(resolved);
  expect(starts.map(e => e.reasoning)).toEqual(effort);
  expect(measured.jobs.flatMap(j => j.tools)).toEqual([
    { name: "edit", status: "completed" }, { name: "edit", status: "completed" },
  ]);
  const branch = p.git("branch", "--format=%(refname:short)", "--list", "wayfinder/*");
  expect(delivered).toContain(branch);
  expect(p.git("rev-list", "--count", p.base + ".." + branch)).toBe("2");
  expect(p.git("rev-parse", "HEAD")).toBe(p.base);
  expect(p.git("status", "--porcelain")).toBe("");
  const { revision } = JSON.parse(db.query<{ state: string }, []>("SELECT state FROM effort").get()!.state);
  expect(approval).not.toContain("Just a plan for now.");
  expect(approval).toContain("Blocked by 1");
  expect(proposal).toBe("");
  for (const [i, ticket] of tickets.entries()) expect(approval).toContain(`${i + 1}. **${ticket.title}**`);
  for (const { body } of [spec, ...tickets]) expect(approval).toContain(body);
  const { name } = db.query<{ name: string }, [string]>("SELECT name FROM display_alias WHERE id=?").get(revision)!;
  expect(name).toMatch(/^[a-z]+-[a-z]+(?:-\d+)?$/);
  expect(revision).toMatch(/^sha256:[a-f0-9]{64}$/);
  for (const view of [approval, proposal]) {
    expect(view).not.toContain("sha256:");
    expect(view).not.toContain(p.base);
  }
  for (const detail of [spec.title, spec.testing[0].seam, name, p.base.slice(0, 10), branch, JSON.stringify(check)]) {
    expect(approval).toContain(detail);
  }
  const approved = { revision, build: true } as const;
  expect(jobs.slice(3, 5)).toEqual([
    { slot: "implement", spec, approved, ticket: tickets[0], parent: p.base },
    { slot: "implement", spec, approved, ticket: tickets[1], parent: p.git("rev-parse", branch + "^") },
  ]);
  const head = p.git("rev-parse", branch);
  expect(output).toContain(head.slice(0, 10));
  expect(output).not.toContain(head);
  const change = { base: p.base, head, diff: p.git("diff", p.base, branch) + "\n",
    verifiedCommits: [{ id: "A", commit: p.git("rev-parse", branch + "^") }, { id: "B", commit: head }] };
  expect(jobs.at(-1)).toMatchObject({ slot: "implement", correction: "advisory" });
  expect(jobs.slice(5, 7).sort((a, b) => a.slot.localeCompare(b.slot))).toEqual([
    { slot: "specReview", ...change, spec, tickets, approved, checks: "subscription checks passed" },
    { slot: "standardsReview", ...change, standards: [] },
  ]);
});
