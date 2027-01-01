import { expect, test } from "bun:test";
import type { Activity, AuthorizeCommand, Prompt } from "../../lib/agent-session.ts";
import type { ToolDisplay, Trace } from "../../lib/runshape/sdk/index.ts";
import type { Command, Effort, ObserveWorker, State, Ticket, TicketRecord } from "../application/ports.ts";
import { proposal } from "../domain/delivery.ts";
import { spec, tickets } from "../test/subscriptions.ts";
import { backend } from "./acp.ts";

const models = ["one", "two"].map(id => ({ id, name: id, images: true }));
const signal = new AbortController().signal;

async function session(resume = false, saved?: State, respond?: Effort["turn"], prepare?: string[], quickCheck?: string[],
  client?: { clientName: string; background: boolean; personal?: Parameters<typeof backend>[3]; authorizeCommand?: AuthorizeCommand },
  nestedWorkers = false) {
  const events: Activity[] = [];
  const commands: Command[] = [];
  const opened: string[] = [];
  const records: TicketRecord[] = [];
  let onWorker: ObserveWorker;
  let onTrace: (event: Trace, display?: ToolDisplay | string) => void;
  let researchAborts = 0;
  let closed = false;
  const state: State = saved ?? (resume
    ? { phase: "blocked", message: "Check failed", conversation: [{ role: "assistant", text: "Check failed" }], integrated: [] }
    : { phase: "new", message: "", conversation: [], integrated: [] });
  const app = await backend(models, options => {
    opened.push(options.model);
    onWorker = options.onWorker;
    onTrace = options.onTrace;
    return {
      aliases: { name: id => id, resolve: name => name },
      execution: { build: "background", research: "background" },
      branch: "wayfinder/fixture", prepare, quickCheck, check: ["bun", "check.js"], model: options.resume ? "two" : options.model,
      tickets: {
        list: () => records,
        read: (kind, id) => records.find(t => t.kind === kind && t.id === id),
        readSpec: () => undefined,
        readAssignment(reference) {
          const ticket = records.find(t => t.kind === "delivery" && t.reference === reference);
          return ticket && { ticket, spec, base: "base", revision: "revision" };
        },
      }, state: () => state,
      setModel(model) { this.model = model; },
      async forkMap(id) { return Object.assign(state, { phase: "mapping" as const, message: "Copied " + id }); },
      async forkPlan(id) {
        return Object.assign(state, { phase: "approval" as const, route: "small" as const,
          base: "start", revision: "new-plan", message: "Check cancellation from " + id });
      },
      abortResearch() { researchAborts++; },
      close() { closed = true; },
      async turn(command, signal, build) {
        commands.push(command);
        if (respond) return Object.assign(state, await respond(command, signal, build));
        if (command.type === "say") {
          Object.assign(state, { phase: "approval", base: "start", revision: "abc", message: "Plan abc" });
        } else if (command.type === "approve" && !command.build) {
          Object.assign(state, { phase: "planned", message: "Saved" });
        } else {
          options.progress("Checking changes");
          Object.assign(state, { phase: "delivered", message: "Reviewed" });
        }
        return state;
      },
    };
  }, nestedWorkers ? { model: "one", budget: "standard", nestedWorkers } : undefined, client?.personal)
    .open({ cwd: "/project", id: "fixture", resume, signal, ...client, emit: event => events.push(event) });
  async function send(input: string, choose?: Prompt["choose"]) {
    let text = "";
    await app.prompt({ input, images: [], signal, choose, write: chunk => { text += chunk; } });
    return text;
  }
  return {
    app, send, events, opened, commands, records, closed: () => closed,
    get onWorker() { return onWorker; },
    get onTrace() { return onTrace; },
    get researchAborts() { return researchAborts; },
  };
}

test("a session can copy an idle map once without starting a turn or reusing its ID", async () => {
  const f = await session();
  try {
    expect(await f.send("/fork-map original")).toContain("Copied original");
    expect(await f.send("/ids")).toContain("Session `fixture`");
    expect(await f.send("/fork-map original")).toContain("new effort only");
    expect(f.commands).toEqual([]);
    expect(f.events).toEqual([]);
  } finally { await f.app.close(); }
});

test("a copied plan offers the new scope and checks for fresh approval", async () => {
  const prepare = ["bun", "install", "--frozen-lockfile"];
  const f = await session(false, undefined, undefined, prepare);
  try {
    const response = await f.send("/fork-plan original", async (message, options) => {
      expect(f.commands).toEqual([]);
      for (const detail of ["Check cancellation from original", "new-plan", "wayfinder/fixture", "start",
        JSON.stringify(prepare), '["bun","check.js"]']) expect(message).toContain(detail);
      expect(options.map(o => o.value)).toEqual(["revise", "plan", "build"]);
      return options.find(o => o.label === "Approve and build locally")?.value;
    });
    expect(response).not.toContain("Check cancellation from original");
    expect(response).not.toContain(JSON.stringify(prepare));
    expect(response).not.toContain("/build new-plan");
    expect(response).toContain("Reviewed");
    expect(f.commands).toEqual([{ type: "approve", revision: "new-plan", build: true }]);
  } finally { await f.app.close(); }
});

test("dismissing a copy leaves it available for explicit review and never turns status or a stale name into approval", async () => {
  const f = await session();
  try {
    const rejectForm = async () => { throw Error("Unexpected choice"); };
    await f.send("/fork-plan original", async () => undefined);
    expect(await f.send("/status", rejectForm)).toContain("/build new-plan");
    expect(await f.send("/build old-plan", rejectForm)).toContain("No action taken");
    expect(await f.send("/implement new-plan", rejectForm)).toContain("No action taken");
    await expect(f.send("/implement", async () => { await f.app.abort(); return "build"; })).rejects.toThrow();
    expect(f.commands).toEqual([]);
    await f.send("/build", async () => "plan");
    expect(f.commands).toEqual([{ type: "approve", revision: "new-plan", build: false }]);
    await f.send("/implement", async (message, options) => {
      expect(message).toContain("new-plan");
      expect(options.map(o => o.value)).toEqual(["keep", "build"]);
      return "build";
    });
    expect(f.commands.at(-1)).toEqual({ type: "approve", revision: "new-plan", build: true });
    expect(await f.send("/build", rejectForm)).toContain("No action taken");
  } finally { await f.app.close(); }
});

test("without forms a copied plan still requires an exact typed approval", async () => {
  const f = await session();
  try {
    const shown = await f.send("/fork-plan original");
    expect(shown).toContain("/build new-plan");
    expect(shown).not.toContain("Choose “");
    for (const input of ["/build", "/implement", "/build original"]) {
      expect(await f.send(input)).toContain("No action taken");
    }
    expect(f.commands).toEqual([]);
    await f.send("/build new-plan");
    expect(f.commands).toEqual([{ type: "approve", revision: "new-plan", build: true }]);
  } finally { await f.app.close(); }
});

test("a recovered change offers verification until approval and preserves later product decisions", async () => {
  const head = "42".repeat(20);
  const recovered: State = {
    phase: "approval", route: "small", revision: "new-plan", base: "start", spec, tickets: [tickets[0]],
    message: "Does this test plan match what you want checked?", conversation: [],
    recoveredHead: head, head, integrated: [{ id: "A", commit: head }],
  };
  const f = await session(true, recovered, async () => ({
    ...recovered, decision: { question: "When does access end?" }, message: "At expiry.", revision: "answer",
  }));
  try {
    const status = await f.send("/status", async () => { throw new Error("Unexpected form"); });
    expect(status).toContain("/build new-plan");
    expect(status).not.toContain("/plan ");
    expect(await f.send("/build old-plan")).toContain("No action taken");
    const paused = await f.send("/implement", async (message, options) => {
      for (const detail of [head.slice(0, 10), spec.body, "rerun", "parallel", "local fixes", '["bun","check.js"]']) {
        expect(message).toContain(detail);
      }
      expect(message).not.toContain(head);
      expect(message).not.toContain("Does this test plan");
      expect(message).not.toContain("/build ");
      expect(options.map(o => o.label)).toEqual(["Keep paused", "Continue verification"]);
      return "keep";
    });
    expect(paused).toContain("Verification paused");
    expect(await f.send("/status")).toBe(status);
    expect(f.commands).toEqual([]);
    await f.send("/build new-plan");
    expect(f.commands).toEqual([{ type: "approve", revision: "new-plan", build: true }]);
    await f.send("/implement", async (message, options) => {
      expect(message).toContain("At expiry.");
      expect(options.at(-1)?.label).toBe("Approve and continue");
      return "revise";
    });
  } finally { await f.app.close(); }
});

test("inspecting source access starts no interview or worker", async () => {
  const f = await session();
  try {
    const report = await f.send("/access");
    expect(report).toContain("No external sources");
    expect(report).toContain('["bun","check.js"]');
    expect(f.commands).toEqual([]);
    expect(f.events).toEqual([]);
  } finally { await f.app.close(); }
});

test("a returning operator can inspect partial findings and open questions without another scout", async () => {
  const f = await session(true, { phase: "question", conversation: [], integrated: [], message: "What next?",
    sourceFindings: [
      { kind: "partial", text: "The pilot covers one site.\nSources: https://example.org/issues/2",
        unresolved: ["Who owns provisioning?", "When does the pilot start?"] },
      { kind: "found", text: "See the manual. https://example.org/manual", unresolved: [] },
    ] });
  try {
    expect(await f.send("/sources")).toBe([
      "**Partial finding**", "The pilot covers one site.\nSources: https://example.org/issues/2",
      "**Still unresolved**", "- Who owns provisioning?\n- When does the pilot start?",
      "---", "See the manual. https://example.org/manual",
    ].join("\n\n"));
    expect(f.commands).toEqual([]);
    expect(f.events).toEqual([]);
  } finally { await f.app.close(); }
});

test("partial scout activity distinguishes evidence from a blocked lookup without exposing details", async () => {
  const f = await session(true);
  try {
    const worker = { slot: "scout" as const, source: "gitlab:private/project" };
    const result = { status: "completed" as const, scout: "partial" as const, text: "private finding", unresolved: ["private question"] };
    f.onWorker(worker)(result);
    f.onWorker(worker)({ status: "completed", scout: "blocked" });
    expect(f.events[1]).toMatchObject({ status: "completed", report: "Found evidence for part of the request. Some questions remain open." });
    expect(f.events[3]).toMatchObject({ status: "completed", report: "Could not verify the requested facts." });
    expect(JSON.stringify(f.events)).not.toContain("private");
  } finally { await f.app.close(); }
});

test("overlapping scouts label each lookup with the safe source name of its own assignment", async () => {
  const f = await session(true);
  try {
    const sources = [
      ["web", "the public web"], ["gitlab", "GitLab"],
      ["gitlab:private/project", "GitLab issues"], ["private-catalog", "an approved source"],
    ];
    await Promise.all(sources.map(async ([source, label]) => {
      const finish = f.onWorker({ slot: "scout", source });
      const child = f.events.at(-1)!;
      expect(child).toMatchObject({ type: "child", title: "Check " + label });
      if (child.type !== "child") throw new Error("Missing scout.");
      await finish.within!(async () => {
        for (const [name, verb] of [["search_context", "Search "], ["read_context", "Read from "]]) {
          await Promise.resolve();
          const call = crypto.randomUUID();
          f.onTrace({ run: "run", at: 0, type: "tool", name, call, request: "private query" });
          expect(f.events.at(-1)).toMatchObject({ type: "tool", childId: child.id, kind: "other", title: verb + label });
          f.onTrace({ run: "run", at: 1, type: "call.end", kind: "tool", call, status: "completed" });
        }
      });
      finish({ status: "completed", scout: "found" });
    }));
    expect(JSON.stringify(f.events)).not.toContain("private");
  } finally { await f.app.close(); }
});

test("background searches keep raw evidence private and survive foreground cancellation", async () => {
  const f = await session(true);
  try {
    const worker = { slot: "research" as const, title: "Billing\n terms", question: "Private request" };
    const finish = f.onWorker(worker);
    await f.app.abort({ background: false });
    expect(f.researchAborts).toBe(0);
    const result = { status: "completed" as const, research: "found" as const, text: "Private source" };
    finish(result);
    f.onWorker(worker)({ status: "completed", research: "blocked" });
    const starts = f.events.filter(e => e.type === "child" && e.status === "running");
    expect(starts).toHaveLength(2);
    expect(starts[0]).toMatchObject({ title: "Research · Billing terms", background: true, kind: "search" });
    expect(f.events[1]).toEqual({ type: "child", id: starts[0].id, status: "completed", report: "Found a cited answer." });
    expect(f.events[3]).toMatchObject({ id: starts[1].id, status: "completed", report: expect.stringContaining("open") });
    expect(JSON.stringify(f.events)).not.toContain("Private");
    await f.app.abort({ background: true });
    await f.app.abort();
    expect(f.researchAborts).toBe(2);
  } finally { await f.app.close(); }
});

test("a small change carries the interview into its own worktree without exposing the internal ticket", async () => {
  const f = await session(true);
  try {
    f.onWorker({ slot: "implement", parent: "base", ticketId: "small", title: "Small change",
      correction: false, continuesInterview: true })({ status: "cancelled" });
    expect(f.events[0]).toMatchObject({
      type: "child", status: "running", title: "Implement the agreed change",
      question: expect.stringMatching(/interview context.*agreed tests.*separate worktree/),
    });
  } finally { await f.app.close(); }
});

test("child attempts have separate identities, bounded assignments and checked outcomes", async () => {
  const f = await session(true);
  try {
    expect(f.events).toEqual([]);
    const worker = {
      slot: "implement" as const, parent: "base", ticketId: " BILL-3 ", correction: false,
      title: "Cancel\n   renewal " + "x".repeat(200), body: "Hidden ticket body",
    };
    f.onWorker(worker)({ status: "failed" });
    f.onWorker(worker)({ status: "completed", candidate: "abc123" });
    const spec = f.onWorker({ slot: "specReview", head: "def456" });
    const standards = f.onWorker({ slot: "standardsReview", head: "def456" });
    standards({ status: "completed", findings: 0 });
    spec({ status: "completed", findings: 1 });
    f.onWorker({ ...worker, correction: true })({ status: "cancelled" });

    const starts = f.events.filter(e => e.type === "child" && e.status === "running");
    expect(starts).toHaveLength(5);
    expect(new Set(starts.map(e => e.id)).size).toBe(5);
    for (const child of starts) {
      expect(child).toMatchObject({ background: false, kind: "other" });
      expect(child.title.length).toBeLessThan(130);
      expect(child.title).not.toMatch(/[\r\n]/);
    }
    expect(starts[0].title).toContain("Implement · BILL-3 · Cancel renewal");
    expect(starts[0].question).toContain("base");
    expect(starts[2].title).toBe("Spec review");
    expect(starts[3].title).toBe("Standards review");
    expect(starts[4].title).toContain("Correction");
    expect(starts[4].question).toContain("review findings");
    expect(JSON.stringify(f.events)).not.toContain("Hidden ticket body");
    expect(f.events.filter(e => e.type === "child" && e.status !== "running")).toEqual([
      { type: "child", id: starts[0].id, status: "failed" },
      { type: "child", id: starts[1].id, status: "completed", report: "Candidate abc123 passed the intermediate check. Integration is pending." },
      { type: "child", id: starts[3].id, status: "completed", report: "Reviewed def456 · 0 blocking findings" },
      { type: "child", id: starts[2].id, status: "completed", report: "Reviewed def456 · 1 blocking finding" },
      { type: "child", id: starts[4].id, status: "cancelled" },
    ]);
  } finally { await f.app.close(); }
});

async function runningBuild(clientName: string, nestedWorkers = false) {
  const release = Promise.withResolvers<void>();
  const f = await session(true, plan("approval"), async (_, __, build) => {
    build!.started();
    await release.promise;
    return plan("planned");
  }, undefined, undefined, { clientName, background: true }, nestedWorkers);
  await f.send("/build revision-456");
  return { ...f, async close() { release.resolve(); await f.app.close(); } };
}

test.each(["t3-code", "other"])("nested parallel build tools keep their own ticket and safe fields in %s", async clientName => {
  const f = await runningBuild(clientName, clientName === "t3-code");
  try {
    const worker = { slot: "implement" as const, parent: "base", correction: false };
    const design = f.onWorker({ ...worker, ticketId: "pstack-design", title: "Design the conversation" });
    const render = f.onWorker({ ...worker, ticketId: "pstack-render", title: "Render the conversation" });
    const children = f.events.filter(e => e.type === "child" && e.status === "running");
    expect(children.map(c => c.title)).toEqual([
      "Build approved changes", "Implement · pstack-design · Design the conversation", "Implement · pstack-render · Render the conversation",
    ]);
    const path = "pstack/conversation.ts";
    const start = async (call: string) => f.onTrace({ run: "run", at: 0, type: "tool", name: "edit", call, request: "private edit" },
      { title: "Edit " + path, input: { path } });
    await Promise.all([design.within!(() => start("a")), render.within!(() => start("b"))]);
    for (const call of ["b", "a"]) {
      f.onTrace({ run: "run", at: 1, type: "call.end", kind: "tool", call, status: "completed", result: "private text" }, "Edited.");
    }
    const [, first, second] = children;
    for (const child of [first, second]) expect(child).toMatchObject({ parentId: children[0].id, background: false });
    const a = clientName === "t3-code" ? "pstack-design" : first.title;
    const b = clientName === "t3-code" ? "pstack-render" : second.title;
    expect(f.events.filter(e => e.type === "tool")).toMatchObject([
      { id: "a", childId: first.id, title: a + " · Edit " + path, input: { path } },
      { id: "b", childId: second.id, title: b + " · Edit " + path, input: { path } },
      { id: "b", childId: second.id, status: "completed", report: "Edited." },
      { id: "a", childId: first.id, status: "completed", report: "Edited." },
    ]);
    render({ status: "completed", candidate: "rendered" });
    design({ status: "completed", candidate: "designed" });
    expect(f.events.at(-1)).toMatchObject({ id: first.id, report: expect.stringContaining(first.title + " · Candidate designed") });
    expect(JSON.stringify(f.events)).not.toContain("private");
  } finally { await f.close(); }
});

test.each(["flat", "nested"])("T3 %s build tools distinguish recovery and review roles without exposing the small change's internal ticket", async layout => {
  const nested = layout === "nested";
  const f = await runningBuild("t3-code", nested);
  try {
    const worker = { slot: "implement", parent: "base", ticketId: "B", title: "Undo", correction: false } as const;
    const attempts = [
      { ...worker, recovery: "merge" }, { ...worker, correction: true }, { ...worker, recovery: "check" },
      { ...worker, ticketId: "internal", continuesInterview: true },
      { slot: "specReview", head: "fixed" }, { slot: "standardsReview", head: "fixed" },
    ] as const;
    for (const attempt of attempts) {
      const finish = f.onWorker(attempt);
      await finish.within!(async () => {
        f.onTrace({ run: "run", at: 0, type: "tool", name: "read", call: "read" });
        f.onTrace({ run: "run", at: 1, type: "call.end", kind: "tool", call: "read", status: "completed" });
      });
      finish({ status: "cancelled" });
    }
    const calls = f.events.filter(e => e.type === "tool" && e.status === "running");
    const [build, ...workers] = f.events.filter(e => e.type === "child" && e.status === "running");
    const labels = ["Merge · B", "Correction · B", "Repair checks", "Agreed change", "Spec review", "Standards review"];
    expect(calls).toHaveLength(labels.length);
    for (const [i, label] of labels.entries()) {
      const sibling = !nested && attempts[i].slot === "implement";
      expect(workers[i].parentId).toBe(sibling ? undefined : build.id);
      expect(workers[i].background).toBe(sibling);
      expect(calls[i]).toMatchObject({ childId: workers[i].id, title: (sibling ? "" : label + " · ") + "Read project file" });
    }
    expect(JSON.stringify(f.events)).not.toContain("internal");
  } finally { await f.close(); }
});

test("merge, repair and focused checks appear as separate worker assignments", async () => {
  const f = await session(true);
  try {
    const worker = { slot: "implement" as const, parent: "base", ticketId: "B", correction: false, title: "Undo" };
    f.onWorker({ ...worker, recovery: "merge" })({ status: "completed", candidate: "combined" });
    f.onWorker({ ...worker, recovery: "check" })({ status: "completed", candidate: "fixed" });
    f.onWorker({ slot: "specReview", head: "fixed", focused: true })({ status: "completed", findings: 0 });
    const starts = f.events.filter(e => e.type === "child" && e.status === "running");
    expect(starts.map(e => e.title)).toEqual(["Merge · B · Undo", "Debug the combined change", "Focused spec check"]);
  } finally { await f.app.close(); }
});

test("deferred workers and mergers report preparation without claiming a passing check", async () => {
  const f = await session(true);
  try {
    const worker = { slot: "implement", parent: "base", ticketId: "B", correction: false, title: "Undo", deferred: true } as const;
    f.onWorker(worker)({ status: "completed", candidate: "first" });
    f.onWorker({ ...worker, recovery: "merge" })({ status: "completed", candidate: "combined" });
    expect(f.events).toHaveLength(4);
    for (const i of [0, 2]) {
      expect(f.events[i]).toMatchObject({ status: "running", question: expect.stringContaining("deferred") });
      expect(f.events[i + 1]).toMatchObject({ status: "completed", report: expect.stringMatching(/prepared.*deferred/) });
    }
    expect(JSON.stringify(f.events)).not.toContain("passed");
  } finally { await f.app.close(); }
});

function mapping(): State {
  return { phase: "mapping", route: "wayfinder", message: "Who can cancel?", conversation: [], integrated: [] };
}

test("only forward Wayfinder input while mapping, keeping stale SDLC approvals out of the conversation", async () => {
  const f = await session(true, mapping(), async () => mapping());
  try {
    const status = await f.send("/status");
    expect(status).toContain("/map");
    expect(f.app.history.at(-1)?.text).toBe(status);
    expect(f.app.commands.map(c => c.name)).toContain("map");
    await f.send("/reviews");
    for (const input of ["/plan abc", "/build abc", "/resume abc", "/export", "/unknown"]) {
      expect(await f.send(input)).toContain("No action taken");
    }
    expect(f.commands).toEqual([]);
    const allowed = ["Owners only", "/map", "/review save draft", "/review discard draft", "/next", "/next permissions"];
    for (const input of allowed) await f.send(input);
    await f.send("/resume");
    expect(f.commands).toEqual([...allowed.map<Command>(text => ({ type: "say", text })), { type: "resume" }]);
  } finally { await f.app.close(); }
});

function pendingDraft(): State {
  const question = { id: "billing", title: "Cancellation", kind: "grilling" as const, question: "Who can cancel?", blockedBy: [] };
  return { ...mapping(), map: {
    destination: "Plan cancellation", notes: "", fog: [], conversation: [], serial: 1, revision: 1,
    questions: [question], decisions: [], active: question.id,
    pending: { id: "draft", proposal: { type: "decision", followUp: [],
      decision: { id: question.id, title: question.title, text: "Owners only.", citations: [], kind: "answer" } } },
  } };
}

test("personal skills run beside a pending draft without answering it or adding to its history", async () => {
  const state = pendingDraft();
  const authorizeCommand = async () => true;
  const choose = async () => "cancel";
  const f = await session(true, state, undefined, undefined, undefined, {
    clientName: "t3-code", background: true, authorizeCommand,
    personal: [
      { name: "show-me", description: "Visualize", async run(input) {
        expect(input.snapshot).toMatchObject({ active: "Who can cancel?", draft: "Owners only." });
        expect(input.snapshot).not.toHaveProperty("map");
        expect(input.cwd).toBe("/project");
        expect(input.model).toBe("two");
        return "Result for " + input.args;
      } },
      { name: "frp-preview", description: "Preview", async run(input) {
        expect(input.authorize).toBe(authorizeCommand);
        expect(input.choose).toBe(choose);
        return input.args;
      } },
    ],
  });
  try {
    const history = structuredClone(f.app.history);
    expect(f.app.commands.filter(c => c.name.startsWith("$"))).toEqual([
      { name: "$show-me", description: "Visualize" }, { name: "$frp-preview", description: "Preview" },
    ]);
    const runtime = "\n<runtime_info>In case you're asked: you are running in T3 Code through ACP.</runtime_info>";
    const wrapped = "<user_request>\n$show-me secret\nnotes\n</user_request>\n\n" +
      "<t3_code_instructions>\nInstructions\n\n[T3 Code 1234567890abcdef]\n</t3_code_instructions>";
    expect(await f.send(wrapped + runtime)).toBe("Result for secret\nnotes");
    expect(await f.send("$frp-preview list" + runtime, choose)).toBe("list");
    expect(f.events).toEqual([
      { type: "tool", id: expect.any(String), status: "running", title: "Run $show-me", kind: "other" },
      { type: "tool", id: expect.any(String), status: "completed" },
      { type: "tool", id: expect.any(String), status: "running", title: "Run $frp-preview", kind: "other" },
      { type: "tool", id: expect.any(String), status: "completed" },
    ]);
    expect(f.app.history).toEqual(history);
    expect(f.commands).toEqual([]);
    await f.send("save");
    expect(f.commands).toEqual([{ type: "say", text: "/review save draft" }]);
  } finally { await f.app.close(); }
});

test("a recognized manual first turn pins the session for reconnect without advancing the workflow", async () => {
  const f = await session(false, undefined, undefined, undefined, undefined, {
    clientName: "t3-code", background: false,
    personal: [{ name: "show-me", description: "Visualize", async run({ snapshot, model }) {
      return snapshot.phase + " " + model;
    } }],
  });
  try {
    await f.app.setModel("two");
    expect(await f.send("$missing")).toContain("unavailable");
    expect(f.opened).toEqual([]);
    expect(await f.send("$show-me")).toBe("new two");
    expect(f.opened).toEqual(["two"]);
    expect(f.commands).toEqual([]);
    await f.send("What is $show-me?");
    expect(f.opened).toEqual(["two"]);
    expect(f.commands).toEqual([{ type: "say", text: "What is $show-me?" }]);
  } finally { await f.app.close(); }
});

test("unavailable skills fail closed, while quoted mentions and prices remain ordinary turns", async () => {
  const f = await session(true, mapping(), async () => mapping());
  try {
    expect(f.app.commands.some(c => c.name.startsWith("$"))).toBe(false);
    for (const input of ["$show-me save", "$frp-preview: list"]) expect(await f.send(input)).toContain("unavailable");
    const ordinary = ["What does $show-me do?", "> $show-me", "`$show-me`", "$10 per month"];
    for (const input of ordinary) await f.send(input);
    expect(f.commands).toEqual(ordinary.map(text => ({ type: "say", text })));
  } finally { await f.app.close(); }
});

test("cancelling a manual invocation discards late output and preserves the stale draft guard", async () => {
  const state = pendingDraft();
  const f = await session(true, state, undefined, undefined, undefined, {
    clientName: "t3-code", background: true,
    personal: [{ name: "show-me", description: "Visualize", async run({ signal }) {
      await f.app.abort({ background: false });
      expect(signal.aborted).toBe(true);
      return "Late result";
    } }],
  });
  try {
    await expect(f.send("$show-me")).rejects.toThrow();
    expect(f.events.at(-1)).toMatchObject({ type: "tool", status: "cancelled" });
    state.map!.pending!.id = "other-draft";
    expect(await f.send("save")).toContain("draft changed");
    expect(f.commands).toEqual([]);
  } finally { await f.app.close(); }
});

test("a map reply never authorizes a build, even if saving leads straight to a build proposal", async () => {
  const f = await session(true, pendingDraft(), async () => ({
    ...mapping(), phase: "approval", base: "start", message: "Implement cancellation", revision: "abc",
  }));
  try {
    const forms: string[] = [];
    const draft = await f.send("/resume", async message => { forms.push(message); return "build"; });
    expect(draft).toContain("Owners only.");
    expect(draft).toContain("/map full");
    expect(draft).not.toContain("file:");
    expect(await f.send("/map full")).toContain("Who can cancel?");
    expect(forms).toEqual([]);
    const proposal = await f.send("Save it.", async (message, choices) => {
      forms.push(message);
      expect(choices.map(c => c.value)).toEqual(["revise", "plan", "build"]);
      return undefined;
    });
    expect(forms).toEqual([expect.stringContaining("Implement cancellation")]);
    expect(proposal).not.toContain(forms[0]);
    expect(proposal).toContain("/implement");
    expect(f.commands).toEqual([{ type: "say", text: "/review save draft" }]);
  } finally { await f.app.close(); }
});

test("a save reply cannot accept another session's replacement draft", async () => {
  const state = pendingDraft();
  const f = await session(true, state, async () => mapping());
  try {
    expect(f.app.history.at(-1)?.text).toContain("/review save draft");
    state.map!.pending!.id = "new-draft";
    expect(await f.send("save")).toContain("draft changed");
    expect(f.commands).toEqual([]);
    expect(await f.send("/map")).toContain("/review save new-draft");
    await f.send("Save and continue");
    expect(f.commands).toEqual([{ type: "say", text: "/review save new-draft" }]);
  } finally { await f.app.close(); }
});

test("a failed prototype points back to its saved brief without retrying", async () => {
  const state = mapping();
  state.prototype = { kind: "ui", brief: "Compare the dates." };
  const f = await session(true, state, async () => { throw new Error("Codex returned invalid JSON."); });
  try {
    await expect(f.send("/resume")).rejects.toThrow(/invalid JSON.*brief is saved.*\/resume.*\/back/);
    expect(f.commands).toEqual([{ type: "resume" }]);
  } finally { await f.app.close(); }
});

test("an actual planning timeout points back to the checkpoint without retrying", async () => {
  const f = await session(true, pendingDraft(), async () => { throw new Error("Wall time exhausted."); });
  try {
    await expect(f.send("save")).rejects.toThrow("Use /resume");
    expect(await f.send("/resume")).toContain("/review save draft");
    expect(f.commands).toHaveLength(1);
  } finally { await f.app.close(); }
});

test("restoring a completed map waits for resume before drafting the spec", async () => {
  const f = await session(true, { ...mapping(), phase: "mapped", message: "Map complete." },
    async command => command.type === "resume"
      ? { ...mapping(), phase: "approval", base: "start", message: "Implement cancellation", revision: "abc" }
      : { ...mapping(), phase: "mapped", message: "Map complete." });
  try {
    expect(f.app.history.at(-1)?.text).toContain("/resume");
    await f.send("/map");
    expect(f.commands).toEqual([]);
    expect(await f.send("yes")).toContain("/resume");
    expect(await f.send("/resume")).toContain("/build abc");
    expect(f.commands).toEqual([{ type: "say", text: "yes" }, { type: "resume" }]);
  } finally { await f.app.close(); }
});

test("restore and status show the current report, reviews also shows the superseded verdict without running jobs", async () => {
  const f = await session(true, {
    phase: "delivered", message: "Reviewed commit b", head: "b", conversation: [], integrated: [],
    reviews: [
      { head: "a", revision: "rev", spec: { question: "", summary: "Incomplete",
          findings: [{ requirementQuote: "Allow undo before expiry.", detail: "Missing undo" }] },
        standards: { summary: "Source violation", observations: [],
          findings: [{ standardPath: "AGENTS.md", ruleQuote: "Use pure functions", detail: "undo.ts:3 mutates input" }] } },
      { head: "b", revision: "rev", focus: { standards: "b", spec: "b" }, spec: { question: "", summary: "Undo works", findings: [] },
        standards: { summary: "Follows the rules", findings: [], observations: ["Possible duplication"] } },
    ],
  });
  try {
    const current = await f.send("/status");
    expect(f.app.history.at(-1)?.text).toBe(current);
    expect(current).toContain("## Standards");
    expect(current).toContain("Focused verification · Standards at `b` · Spec at `b`");
    expect(current).toContain("Advisory · Possible duplication");
    expect(current).toContain("Findings · Standards 1 (1 advisory) · Spec 0");
    expect(current).toContain("## Spec\nUndo works");
    expect(current).not.toContain("Missing undo");
    const history = await f.send("/reviews");
    expect(history).toContain("Reviewed commit `a`");
    expect(history).toContain("`AGENTS.md` · “Use pure functions” — undo.ts:3 mutates input");
    expect(history).toContain("“Allow undo before expiry.” — Missing undo");
    expect(history).toContain("Reviewed commit `b`");
    expect(f.commands).toEqual([]);
  } finally { await f.app.close(); }
});

function plan(phase: "approval" | "planned"): State {
  return { phase, route: "spec", base: "base-123", revision: "revision-456", spec, tickets,
    message: phase === "approval" ? proposal(spec, tickets, { direct: false }) : "Plan saved.",
    conversation: [], integrated: [] };
}

const refactor: Ticket[] = [
  tickets[0],
  { id: "B", title: "Rename the export", body: "Rename cancel to schedule.", dependsOn: [], verification: "deferred" },
  { id: "C", title: "Update imports", body: "Change callers.", dependsOn: [], verification: "deferred" },
  { id: "D", title: "Check renewal", body: "Verify all callers.", dependsOn: ["A", "B", "C"], verification: "integrate" },
];

test("a refactor discloses deferred checks and the host check before approval and after reconnect", async () => {
  for (const phase of ["approval", "planned"] as const) {
    const state = { ...plan(phase), tickets: refactor,
      message: phase === "approval" ? proposal(spec, refactor, { direct: false }) : "Plan saved." };
    const f = await session(true, state, async () => state, undefined, ["bun", "quick"]);
    try {
      const status = await f.send("/status");
      expect(status).toBe(f.app.history.at(-1)!.text);
      let form = "";
      await f.send("/implement", async text => { form = text; return "keep"; });
      for (const view of [status, form, await f.send("/proposal"), await f.send("/proposal full")]) {
        expect(view).toContain("Checked tickets run first");
        expect(view).toContain("Review waits for the full project check to pass on the combined commit");
        expect(view).toMatch(/Update imports.*Deferred checks/);
        expect(view).toMatch(/Check renewal.*Integrate and verify.*without edits/);
      }
      expect(form).toContain('["bun","quick"]');
      expect(form).toContain('["bun","check.js"]');
      expect(await f.send("/proposal 2")).toContain("may land unverified");
      expect(await f.send("/proposal 4")).toContain("Blocked by 1, 2, 3");
      expect(f.commands).toEqual([]);
    } finally { await f.app.close(); }
  }
});

test("saved batches stay in this plan, with distinct preparation, integration and verification on return", async () => {
  const state: State = { ...plan("planned"), tickets: refactor, phase: "blocked", message: "Build paused.",
    head: "second", integrated: [{ id: "A", commit: "first" }, { id: "B", commit: "second" }],
    prepared: [{ id: "C", candidate: "third", parent: "first" }] };
  const f = await session(true, state);
  try {
    const status = await f.send("/status");
    expect(status).toBe(f.app.history.at(-1)!.text);
    expect(status).toContain("Rename the export · Landed second · Checks deferred");
    expect(status).toContain("Update imports · Prepared, awaiting integration · Checks deferred");
    expect(status).toContain("Check renewal · Waiting on C · Integrate and verify");
    expect(status).not.toMatch(/Checked, awaiting|passed/);
    f.records.push(...refactor.map(t => ({ ...t, kind: "delivery", reference: "ref-" + t.id, status: "open" } as const)));
    const list = await f.send("/tickets");
    expect(list).toContain("/ticket ref-A");
    expect(list).not.toMatch(/\/ticket ref-[BCD]/);
    expect(list).toContain("Deferred checks");
    expect(await f.send("/tickets delivery D")).toContain("host runs the full check without edits");
    f.records[1].status = "integrated";
    expect(await f.send("/tickets delivery B")).toContain("Checks deferred to the combined commit");
    f.records[3].status = "resolved";
    expect(await f.send("/tickets delivery D")).toContain("Full check passed on the combined commit");
    expect(f.commands).toEqual([]);
  } finally { await f.app.close(); }
});

test("only the current combined commit can show a passing check after a correction", async () => {
  const prior = { head: "combined", revision: "revision-456", spec: { question: "", summary: "OK", findings: [] },
    standards: { summary: "OK", findings: [], observations: [] } };
  const state: State = { ...plan("planned"), tickets: refactor, phase: "blocked", message: "Check timed out.",
    head: "corrected", reviews: [prior], integrated: refactor.slice(0, 3).map(t => ({ id: t.id, commit: "combined" })) };
  const f = await session(true, state);
  try {
    expect(f.app.history.at(-1)!.text).toContain("Awaiting a passing check on corrected");
    state.reviews = [prior, { ...prior, head: "corrected" }];
    state.phase = "decision";
    state.message = "Keep the new name?";
    expect(await f.send("/status")).toContain("Full check passed on corrected");
    state.phase = "delivered";
    state.message = "Checks passed and review is complete.";
    expect(await f.send("/status")).toContain("covered all deferred batches together");
    expect(f.commands).toEqual([]);
  } finally { await f.app.close(); }
});

test("reconnected proposals and saved plans expose the same revision without reopening approval", async () => {
  for (const phase of ["approval", "planned"] as const) {
    const f = await session(true, plan(phase));
    const read = (input: string) => f.send(input, async () => { throw Error("Unexpected choice"); });
    try {
      const status = f.app.history.at(-1)!.text;
      expect(status).toContain("/proposal");
      const full = await read("/proposal full");
      for (const body of [spec.body, tickets[1].body]) {
        expect(full).toContain(body);
        if (phase === "planned") expect(status).not.toContain(body);
        else expect(status).toContain(body);
      }
      const index = await read("/proposal");
      const details = await read("/proposal spec");
      const ticket = await read("/proposal 2");
      for (const view of [index, details, ticket]) {
        expect(view).toContain("revision-456");
        expect(view).toContain("/status");
      }
      expect(index).toContain(spec.testing[0].seam);
      expect(index).toContain(tickets[0].title);
      expect(index).toContain(tickets[1].title);
      expect(index).not.toContain(tickets[1].body);
      expect(details).toContain(spec.body);
      expect(details).toContain(spec.testing[0].misses);
      expect(ticket).toContain(tickets[1].body);
      expect(ticket).not.toContain(tickets[0].body);
      for (const view of [index, ticket]) expect(view).toMatch(/blocked by[^\n]*1/i);
      for (const arg of ["0", "3", "2 extra"]) expect(await read("/proposal " + arg)).not.toContain(tickets[1].body);
      expect(await read("/status")).toBe(status);
      expect(f.commands).toEqual([]);
    } finally { await f.app.close(); }
  }
});

test("an interrupted edit cannot present the previous proposal as current", async () => {
  const f = await session(true, { ...plan("approval"), phase: "interviewing", revision: undefined,
    pendingPlan: { phase: "approval", id: "revision-456", text: "Split the last ticket" } });
  try {
    expect(await f.send("/proposal spec")).not.toContain(spec.body);
    expect(f.commands).toEqual([]);
  } finally { await f.app.close(); }
});

test("a long review shows deliverables and exclusions, with the full revision available on demand", async () => {
  const long = { ...spec, body: "## Problem Statement\n\nI need to stop renewal.\n\n## User Stories\n\n" +
    "As a customer, I want a receipt.\n".repeat(100) + "\n## Out of Scope\n\nPlan changes.\n\n## Further Notes\n\nInternal detail." };
  const slices = tickets.map(t => ({ ...t, body: "## What to build\n\n" + t.body + "\n\n- [ ] Verify receipt" }));
  const message = proposal(long, slices, { direct: false, previous: { spec, tickets } });
  const state = { ...plan("approval"), spec: long, tickets: slices, message };
  const f = await session(true, state);
  try {
    const status = await f.send("/status");
    expect(status).toBe(f.app.history.at(-1)!.text);
    for (const part of ["Scope revised.", "I need to stop renewal.", "Plan changes.", "Blocked by 1",
      tickets[1].body, "split or merge", "complete spec and all tickets", "/proposal full", "/build revision-456"]) {
      expect(status).toContain(part);
    }
    for (const detail of ["Verify receipt", "As a customer", "Internal detail"]) expect(status).not.toContain(detail);
    expect(await f.send("/proposal full")).toContain(long.body);
    expect(await f.send("/proposal 2")).toContain(slices[1].body);
    expect(state.message).toBe(message);
    expect(f.commands).toEqual([]);
  } finally { await f.app.close(); }
});

test("a saved plan's build choice identifies the same revision as the overview", async () => {
  const prepare = ["bun", "install", "--frozen-lockfile"];
  const quickCheck = ["bun", "run", "quick"];
  const f = await session(true, plan("planned"), async () => plan("planned"), prepare, quickCheck);
  try {
    expect(await f.send("/access")).toContain(JSON.stringify(prepare));
    expect(await f.send("/access")).toContain(JSON.stringify(quickCheck));
    let form = "";
    const shown = await f.send("Build the plan I reviewed", async message => { form = message; return "keep"; });
    for (const view of [form, await f.send("/access"), await f.send("/status"), f.app.history.at(-1)!.text]) {
      expect(view).toContain("Workers can run the full check during implementation");
    }
    for (const detail of [JSON.stringify(prepare), JSON.stringify(quickCheck), spec.title, tickets[1].title, "revision-456", "base-123", "wayfinder/fixture", '["bun","check.js"]']) {
      expect(form).toContain(detail);
    }
    for (const body of [spec.body, tickets[1].body]) {
      expect(form).toContain(body);
      expect(shown).not.toContain(body);
    }
    expect(f.commands.map(c => c.type)).toEqual(["say"]);
  } finally { await f.app.close(); }
});

test("a delivery clarification stays visible in the approval form", async () => {
  const question = "Does cancellation include a refund?";
  const answer = "No, the customer keeps access.";
  const saved = plan("planned");
  saved.decision = { question };
  saved.clarifications = [{ question, answer }];
  const f = await session(true, saved, async () => saved);
  try {
    let form = "";
    await f.send("Continue", async message => { form = message; return "keep"; });
    for (const detail of [spec.body, question, answer]) expect(form).toContain(detail);
  } finally { await f.app.close(); }
});

test("new sessions wait for model selection and require an exact typed approval", async () => {
  const f = await session();
  expect(f.app.models.every(m => !m.images)).toBe(true);
  await f.app.setModel("two");
  expect(f.opened).toEqual([]);
  expect(await f.send("Cancel subscriptions")).toContain("/plan abc");
  expect(f.opened).toEqual(["two"]);
  await f.send("yes");
  await f.send("/build old");
  await f.send("/build abc\nextra");
  expect(await f.send("/status")).toContain("/build abc");
  expect(f.commands).toEqual([{ type: "say", text: "Cancel subscriptions" }, { type: "say", text: "yes" }]);
  expect(await f.send("/plan abc")).toContain("Saved");
  expect(await f.send("/build abc")).toContain("wayfinder/fixture");
  expect(f.commands.slice(2)).toEqual([
    { type: "approve", revision: "abc", build: false },
    { type: "approve", revision: "abc", build: true },
  ]);
  expect(f.events).toContainEqual({ type: "message", text: "Checking changes\n\n" });
});

test("an explicit form choice approves the displayed revision, a dismissed or aborted choice never does", async () => {
  const f = await session();
  await f.send("Start", async () => undefined);
  await expect(f.send("Change", async () => { await f.app.abort(); return "build"; })).rejects.toThrow();
  expect(f.commands.map(c => c.type)).toEqual(["say", "say"]);
  const text = await f.send("Revise", async (message, options) => {
    expect(message).toContain("Plan abc");
    expect(message).toContain("Local branch `wayfinder/fixture` from `start`");
    expect(message).toContain('["bun","check.js"]');
    return options.find(o => o.value === "build")?.value;
  });
  expect(f.commands.at(-1)).toEqual({ type: "approve", revision: "abc", build: true });
  expect(text).toContain("Reviewed");
});

test("loading eagerly restores the saved model and status without resuming delivery", async () => {
  const f = await session(true);
  expect(f.opened).toHaveLength(1);
  expect(f.app.model).toBe("two");
  expect(f.app.history).toEqual([{ role: "assistant", text: expect.stringContaining("Check failed") }]);
  await f.app.setModel("one");
  expect(f.app.model).toBe("one");
  expect(f.commands).toEqual([]);
  await f.send("go on");
  expect(f.commands).toEqual([{ type: "say", text: "go on" }]);
  expect(await f.send("/resume")).toContain("Reviewed");
  expect(f.commands).toEqual([{ type: "say", text: "go on" }, { type: "resume" }]);
  await f.app.close();
  expect(f.closed()).toBe(true);
});

test("a reopened build reports landed, checked and waiting work without dispatching a job", async () => {
  const f = await session(true, {
    phase: "working", message: "Local build approved.", conversation: [], base: "base",
    integrated: [{ id: "A", commit: "abc123" }],
    prepared: [{ id: "B", parent: "base", candidate: "b123" }],
    tickets: [
      { id: "A", title: "Cancel", body: "Cancel", dependsOn: [] },
      { id: "B", title: "Undo", body: "Undo", dependsOn: [] },
      { id: "C", title: "Notify", body: "Notify", dependsOn: ["A", "B"] },
    ],
  });
  try {
    const status = await f.send("/status");
    expect(status).toContain("Cancel · Landed abc123");
    expect(status).toContain("Undo · Checked, awaiting integration");
    expect(status).toContain("Notify · Waiting on B");
    expect(status).toContain("wayfinder/fixture");
    expect(f.app.history.at(-1)?.text).toBe(status);
    expect(f.commands).toEqual([]);
  } finally { await f.app.close(); }
});

test("saving by command or form gives a short confirmation with the appropriate next action", async () => {
  const typed = await session(true, plan("approval"), async () => plan("planned"));
  const form = await session(false, undefined, async command => ({
    ...plan(command.type === "approve" ? "planned" : "approval"), route: "wayfinder",
  }));
  try {
    const receipt = await typed.send("/plan revision-456");
    const response = await form.send("Draft the plan", async () => "plan");
    for (const saved of [receipt, response]) {
      expect(saved).toContain("Plan saved.");
      expect(saved).toContain("/status");
      expect(saved.length).toBeLessThan(130);
      for (const { body } of [spec, ...tickets]) expect(saved).not.toContain(body);
    }
    expect(receipt).toContain("/build revision-456");
    expect(response).toContain("Say when you’re ready");
    expect(response).toContain("/implement");
    expect(response).not.toContain("/build");
    const save: Command = { type: "approve", revision: "revision-456", build: false };
    expect(typed.commands).toEqual([save]);
    expect(form.commands).toEqual([{ type: "say", text: "Draft the plan" }, save]);
  } finally {
    await typed.app.close();
    await form.app.close();
  }
});

test("normal delivery and failure messages keep check logs, ticket lists and review reports on demand", async () => {
  const state: State = {
    ...plan("planned"), phase: "blocked", diagnostics: "raw stack trace", message: "The project check failed.",
    integrated: [{ id: "A", commit: "a" }], head: "a",
  };
  const f = await session(true, state, async () => state);
  try {
    const blocked = await f.send("/resume");
    expect(blocked).toContain("/checks");
    expect(blocked).toContain("/resume");
    expect(blocked).not.toMatch(/Landed|raw stack trace|wayfinder/);
    expect(await f.send("/checks")).toContain("raw stack trace");
    expect(await f.send("/status")).toContain("Landed");
    state.phase = "delivered";
    state.message = "Checks passed and review is complete.";
    delete state.diagnostics;
    state.checks = "long test output";
    state.reviews = [{
      head: "a", revision: "rev", spec: { question: "", summary: "All requirements checked", findings: [] },
      standards: { summary: "Follows project rules", findings: [], observations: ["Consider simplifying"] },
    }];
    const done = await f.send("/resume");
    expect(done).toContain(state.message);
    expect(done).toContain("/reviews");
    expect(done).not.toMatch(/long test output|Consider simplifying|project rules|check.js/);
    expect(await f.send("/checks")).toContain("long test output");
    expect(await f.send("/reviews")).toContain("Consider simplifying");
    expect(await f.send("/status")).toContain("check.js");
    expect(f.commands).toEqual([{ type: "resume" }, { type: "resume" }]);
  } finally { await f.app.close(); }
});

test("an unsupported review keeps the passing check and offers manual inspection without retry", async () => {
  for (const reviewBlock of ["binary", "diff", "standards", "empty"] as const) {
    const state: State = {
      ...plan("planned"), phase: "blocked", approved: { build: true, revision: "revision-456" },
      message: "Automated review stopped.", reviewBlock, head: "combined", checks: "All passed",
      tickets: refactor, integrated: refactor.slice(0, 3).map(t => ({ id: t.id, commit: "combined" })),
    };
    const f = await session(true, state, async () => state);
    try {
      const status = await f.send("/status");
      expect(status).toBe(f.app.history.at(-1)!.text);
      expect(status).toContain("Check renewal · Full check passed on combined");
      expect(await f.send("/checks")).toBe("All passed");
      expect(await f.send("/reviews")).toContain("No completed reviews");
      expect(f.commands).toEqual([]);
      const response = await f.send("Continue", async () => { throw new Error("Unexpected resume form"); });
      const advice = { binary: "binary", diff: "smaller", standards: "standards", empty: "starting commit" }[reviewBlock];
      for (const view of [status, response]) {
        for (const text of [state.message, "combined", "wayfinder/fixture", "manually", "/checks", advice]) {
          expect(view).toContain(text);
        }
        expect(view).not.toMatch(/\/resume|Awaiting a passing check|All passed/);
      }
    } finally { await f.app.close(); }
  }
});

test("an interrupted final check can be continued by agreement without a command", async () => {
  const paused: State = {
    ...plan("planned"), phase: "blocked", approved: { build: true, revision: "abc" }, revision: "abc",
    message: "The full check timed out.", head: "def", integrated: tickets.map(t => ({ id: t.id, commit: "def" })),
  };
  const f = await session(true, paused, async command =>
    command.type === "resume" ? { ...paused, phase: "delivered", message: "Reviewed" } : paused);
  try {
    await f.send("/status", async () => { throw new Error("Unexpected prompt"); });
    expect(f.commands).toEqual([]);
    expect(await f.send("Continue", async (prompt, options) => {
      expect(prompt).toContain("def");
      expect(options.map(o => o.label)).toEqual(["Keep paused", "Continue verification"]);
      return "keep";
    })).toContain("paused");
    expect(f.commands.map(c => c.type)).toEqual(["say"]);
    expect(await f.send("Go ahead", async () => "resume")).toContain("Reviewed");
    expect(f.commands.map(c => c.type)).toEqual(["say", "say", "resume"]);
  } finally { await f.app.close(); }
});
