import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage as reply, fauxToolCall as tool, getCurrentTools } from "@earendil-works/pi-ai";
import type { Source } from "../../lib/context/index.ts";
import type { Activity } from "../../lib/agent-session.ts";
import { createPi } from "../../lib/index.ts";
import { backend } from "../adapters/acp.ts";
import { piExecutor } from "../adapters/pi.ts";
import { open } from "../compose.ts";
import { project, testing } from "./subscriptions.ts";

test("proposal discussion and conversion to a map keep verified sources across reconnect", async () => {
  using p = project();
  const ref = "https://example.org/terms";
  const context = [{ id: "web", description: "Terms", async read() { return "Raw terms"; } }];
  const provider = createFauxCore({ models: [{ id: "faux-1", reasoning: true }] });
  const answer = (value: object) => reply(JSON.stringify(value));
  const interview = (kind: string, text: string) => answer({ kind, text, notes: [], testing: kind === "small" ? testing : [] });
  const scout = (text: string, unresolved: string[] = []) => [
    reply(tool("scout_source", { source: "web", question: "Check paid terms." }), { stopReason: "toolUse" }),
    reply(tool("read_context", { source: "web", ref }), { stopReason: "toolUse" }),
    answer({ kind: unresolved.length ? "partial" : "found", unresolved, text }),
  ];
  const question = { id: "refund", title: "Refund", kind: "grilling", question: "Offer a refund?", blockedBy: [] };
  const facts = ["Paid time is prepaid.", "No late fee.", "Refunds are optional.", "Refunds require approval."];
  const unknown = "Who approves refunds?";
  provider.setResponses([
    interview("small", "Cancel renewal."),
    ...scout(facts[0]), interview("explain", "Paid time is protected."),
    ...scout(facts[1]), interview("present", "Review the proposal."),
    interview("wayfinder", "Map cancellation."),
    ...scout(facts[2]), answer({ kind: "draft", text: "Review.", questions: [question], destination: "", notes: "", reopen: [], fog: [] }),
    ...scout(facts[2]), ...scout(facts[3], [unknown]), answer({ kind: "ask", text: question.question, followUp: [], notes: [] }),
  ]);
  const check = ["true"];
  const executor = piExecutor(p.repo, async () => createPi(provider.getModel(), provider.streamSimple), check, [], undefined, undefined, context);
  const options = { repo: p.repo, dir: p.dir, id: "sources", check, executor, context };
  const effort = open(options);
  const say = (text: string) => effort.turn({ type: "say", text });
  try {
    try {
      const proposal = await say("Stop renewal.");
      for (const text of ["Why keep access?", "Show me the proposal again."]) {
        const reply = await say(text);
        expect(reply.revision).toBe(proposal.revision);
        expect(reply.conversation).toEqual(proposal.conversation);
      }
      await say("Map refund decisions first.");
      const draft = await say("Yes.");
      expect(draft.agreement).toBe("Cancel renewal.");
      const active = await say("/review save " + draft.map!.pending!.id);
      expect(active.map?.active).toBe(question.id);
      expect(JSON.stringify(active.map)).not.toContain(ref);
    } finally { await effort.close(); }
    const signal = new AbortController().signal;
    const app = backend([{ id: "workflow", name: "Workflow", images: false }], () => open({ ...options, resume: true }));
    const session = await app.open({ cwd: p.repo, id: options.id, signal, resume: true, emit() {} });
    const calls = provider.state.callCount;
    let saved = "";
    try {
      await session.prompt({ input: "/sources", images: [], signal, write: text => { saved += text; } });
      for (const text of [...facts, unknown]) expect(saved.split(text)).toHaveLength(2);
      expect(saved).toContain(ref);
      expect(saved).not.toContain("Raw terms");
      expect(provider.state.callCount).toBe(calls);
    } finally { await session.close(); }
  } finally { executor.close(); }
});

test("an interview keeps a documented pilot and its unresolved ownership question across reconnect", async () => {
  using p = project();
  const ref = "https://gitlab.example.org/infra/-/issues/2";
  const linked = "https://gitlab.example.org/product/-/issues/264";
  const finding = "The issue proposes a keyless analytics pilot for one site.";
  const question = "Who owns provisioning?";
  const raw = "Internal notes from the pilot discussion";
  const reads: string[] = [];
  const context = [{
    id: "gitlab", description: "Team issues",
    async read(url: string) {
      reads.push(url);
      if (url !== ref) throw new Error("Linked issue unavailable.");
      return raw + "\n" + finding;
    },
  }];
  const provider = createFauxCore({ models: [{ id: "faux-1", reasoning: true }] });
  const read = (url: string) => tool("read_context", { source: "gitlab", ref: url });
  let interview = "";
  provider.setResponses([
    reply(tool("scout_source", { source: "gitlab", question: "What is planned and who owns it?" }), { stopReason: "toolUse" }),
    reply([read(ref), read(linked)], { stopReason: "toolUse" }),
    reply(JSON.stringify({ kind: "partial", text: finding, unresolved: [question] })),
    ({ messages }) => {
      interview = JSON.stringify(messages);
      return reply(JSON.stringify({ kind: "question", text: "Should the pilot include other sites?", notes: [], testing: [] }));
    },
  ]);
  const check = ["true"];
  const executor = piExecutor(p.repo, async () => createPi(provider.getModel(), provider.streamSimple), check, [], undefined, undefined, context);
  const app = backend([{ id: "workflow", name: "Workflow", images: false }], options =>
    open({ ...options, dir: p.dir, check, executor, context }));
  const events: Activity[] = [];
  const signal = new AbortController().signal;
  async function prompt(input: string, resume: boolean) {
    const session = await app.open({ cwd: p.repo, id: "pilot", signal, resume, emit: e => events.push(e) });
    let output = "";
    try {
      await session.prompt({ input, images: [], signal, write: text => { output += text; } });
      return output;
    } finally { await session.close(); }
  }
  try {
    await prompt("Look up the analytics pilot.", false);
    expect(events).toContainEqual(expect.objectContaining({ type: "child", status: "completed", report: expect.stringContaining("part of") }));
    expect(JSON.stringify(events)).not.toContain(question);
    const saved = await prompt("/sources", true);
    for (const text of [interview, saved]) {
      expect(text).toContain(finding);
      expect(text).toContain(question);
      expect(text).toContain(ref);
      expect(text).not.toContain(linked);
      expect(text).not.toContain(raw);
    }
    expect(reads).toEqual([ref, linked]);
    expect(provider.state.callCount).toBe(4);
  } finally { executor.close(); }
});

test("a fresh analytics interview consults a primary source and keeps just the scout's finding and reference", async () => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-"));
  const repo = join(dir, "project");
  mkdirSync(repo);
  const ref = "https://registry.example.org/analytics/import";
  const raw = "Provider manual, page 14. Import accepts a numeric property ID.";
  const finding = "Existing properties can be imported by ID.";
  const query = "GA4 import";
  const calls: string[] = [];
  const source = {
    id: "web", description: "Public provider documentation", credential: "private-session-key",
    async search(text: string) {
      calls.push(text);
      return [{ ref, title: "Import a property" }];
    },
    async read(url: string) {
      calls.push(url);
      return "Other provider manual entries. ".repeat(1500) + raw;
    },
  };
  const provider = createFauxCore({ models: [{ id: "faux-1", reasoning: true }] });
  const opening = "I manage several private experiments. Can OpenTofu adopt existing GA4 properties?";
  const question = "Should we adopt all existing properties?";
  const answer = (body: object) => reply(JSON.stringify(body));
  provider.setResponses([
    reply(tool("scout_source", { source: "web", question: "How does GA4 property import work?" }), { stopReason: "toolUse" }),
    reply(tool("search_context", { source: "web", query }), { stopReason: "toolUse" }),
    reply(tool("read_context", { source: "web", ref, find: "import accepts" }), { stopReason: "toolUse" }),
    answer({ kind: "found", unresolved: [], text: finding }),
    answer({ kind: "question", text: question, notes: [], testing: [] }),
    answer({ kind: "question", text: "Which projects should we include?", notes: [], testing: [] }),
  ]);
  const requests: { tools: string[]; history: string }[] = [];
  const check = ["true"];
  function connect(context: Source[], resume: boolean) {
    const executor = piExecutor(repo, async () => createPi(provider.getModel(), (model, input, options) => {
      requests.push({ tools: getCurrentTools(input.messages).map(t => t.name), history: JSON.stringify(input.messages) });
      return provider.streamSimple(model, input, options);
    }), check, [], undefined, async () => false, context);
    const app = open({ repo, dir, id: "analytics", check, executor, resume, context });
    return { app, async [Symbol.asyncDispose]() { await app.close(); executor.close(); } };
  }
  try {
    {
      await using first = connect([source], false);
      const { app } = first;
      expect(await app.turn({ type: "say", text: opening })).toMatchObject({ phase: "question", message: question });
    }
    expect(calls).toEqual([query, ref]);
    expect(requests[0].tools).toContain("scout_source");
    for (const scout of requests.slice(1, 4)) {
      expect(scout.history).not.toContain(opening);
      expect(scout.tools.sort()).toEqual(["read_context", "search_context"]);
    }
    expect(requests[3].history).toContain(raw);
    expect(requests[3].history).not.toContain("Other provider manual entries. ".repeat(20));
    {
      await using resumed = connect([source], true);
      await resumed.app.turn({ type: "say", text: "Only selected projects." });
      const saved = resumed.app.state().sourceFindings?.map(report => report.text).join("\n");
      expect(saved).toContain(finding);
      expect(saved).toContain(ref);
      expect(saved).not.toContain(raw);
    }
    expect(requests).toHaveLength(6);
    for (const interview of requests.slice(4)) {
      expect(interview.history).toContain(finding);
      expect(interview.history).toContain(ref);
      expect(interview.history).not.toContain(raw);
      expect(interview.tools).not.toContain("read_context");
    }
    expect(JSON.stringify(requests)).not.toContain(source.credential);
    expect(calls).toEqual([query, ref]);
    expect(readdirSync(repo)).toEqual([]);
    expect(() => connect([source, { ...source, id: "private" }], true)).toThrow(/tool/i);
    expect(() => connect([], true)).toThrow(/tool/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("independent scouts overlap, but the interview and saved sources keep request order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scouts-"));
  const repo = join(dir, "project");
  mkdirSync(repo);
  const finished = Promise.withResolvers<void>();
  const events: string[] = [];
  const ids = ["web", "gitlab"];
  const context = ids.map(id => ({
    id, description: id,
    async read() {
      if (id === "web") await finished.promise;
      return "private passage from " + id;
    },
  }));
  const provider = createFauxCore({ models: [{ id: "faux-1", reasoning: true }] });
  const reports = ids.map(id => ({ kind: "found" as const, unresolved: [], text: id + " finding\nSources: https://example.org/" + id }));
  let transcript: string[] = [];
  provider.setResponses([
    reply(ids.map(source => tool("scout_source", { source, question: "Check " + source })), { stopReason: "toolUse" }),
    ...ids.map(source => reply(tool("read_context", { source, ref: "https://example.org/" + source }), { stopReason: "toolUse" })),
    ...ids.toReversed().map(id => reply(JSON.stringify({ kind: "found", unresolved: [], text: id + " finding" }))),
    ({ messages }) => {
      transcript = messages.flatMap(m => m.role === "toolResult" ? [JSON.stringify(m.content)] : []);
      return reply(JSON.stringify({ kind: "question", text: "Proceed?", notes: [], testing: [] }));
    },
  ]);
  const check = ["true"];
  const executor = piExecutor(repo, async () => createPi(provider.getModel(), provider.streamSimple), check, [], undefined, async () => false, context);
  const app = open({ repo, dir, id: "parallel", check, executor, context,
    onWorker(worker) {
      if (worker.slot !== "scout") throw new Error("Unexpected worker");
      events.push("start " + worker.source);
      return () => {
        events.push("finish " + worker.source);
        if (worker.source === "gitlab") finished.resolve();
      };
    },
  });
  // Release a serial implementation too so the assertion can report its actual ordering.
  const watchdog = setTimeout(finished.resolve, 3000);
  try {
    await app.turn({ type: "say", text: "Check both sources." });
    expect(events).toEqual(["start web", "start gitlab", "finish gitlab", "finish web"]);
    expect(app.state().sourceFindings).toEqual(reports);
    expect(transcript).toHaveLength(2);
    ids.forEach((id, i) => expect(transcript[i]).toContain(id + " finding"));
    expect(transcript.join("")).not.toContain("private passage");
  } finally {
    clearTimeout(watchdog);
    await app.close();
    executor.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
