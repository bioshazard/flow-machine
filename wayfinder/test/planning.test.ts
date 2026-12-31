import { researchPool } from "../application/research.ts";
import { expect, test } from "bun:test";
import { compile } from "@earendil-works/pi-schema";
import { digest } from "../../lib/runshape/core/index.ts";
import { notesFor } from "../application/documents.ts";
import { planning } from "../application/planning.ts";
import type { Command, Job, Ports, State } from "../application/ports.ts";
import { validateGrill } from "../domain/contracts.ts";
import { accept, frontier, planSchema, validateChart, type Chart, type Planning, type Question } from "../domain/planning.ts";

const decision: Question = { id: "access", kind: "grilling", title: "Paid access",
  question: "Should customers retain access until renewal?", blockedBy: [] };
const source: Question = { id: "terms", kind: "research", title: "Terms",
  question: "What does the contract promise?", blockedBy: [] };
const draft = (questions: Question[], fog: string[] = []): Chart =>
  ({ kind: "draft", text: "Settle cancellation rules.", destination: "", reopen: [], notes: "", questions, fog });
const ask = { kind: "ask", text: decision.question, followUp: [] };
const answer = { kind: "answer", text: "Keep paid access until renewal.", followUp: [] };

function fixture(...results: unknown[]) {
  let state: State = { phase: "new", route: "wayfinder", message: "Plan cancellation.",
    integrated: [], conversation: [{ role: "user", text: "Make it easier to cancel." }] };
  const jobs: Job[] = [];
  const controller = new AbortController();
  const never = (): never => { throw new Error("Unexpected work."); };
  const objects = { put: digest, get: never };
  const ports: Ports = {
    implementationWorkers: 2,
    project: { root: "/project", effort: "test" },
    objects, research: researchPool(objects).forTurn(job => ports.invoke(job)),
    planningHistory: never,
    documents: never, tickets: { read: never, list: never, create: never, update: never, delete: never, transaction: never,
      saveSpec: never, readSpec: never, reference: never, savePlan: never, readAssignment: never },
    signal: controller.signal, check: [], progress() {}, onWorker: never, save: never,
    revision: digest,
    git: {
      async baseline() { return "ready"; }, initialize: never, async base() { return "main"; },
      head: never, prepare: never, combine: never, resolve: never, verifyChild: never, advance: never, prune: never, inspect: never,
    },
    prototype: { prepare: never, verify: never, locate: never },
    invoke: (async (job: Job) => {
      jobs.push(job);
      const next = results.shift();
      if (next instanceof Error) throw next;
      return next ?? never();
    }) as Ports["invoke"],
  };
  const turn = (command: Command) => planning(ports, structuredClone(state), command, s => {
    digest(s);
    state = structuredClone(s);
    return s;
  }).then(result => {
    if (result.map) state = { ...result, map: ports.research.collect(result.map) };
    return state;
  });
  const say = (text: string) => turn({ type: "say", text });
  return { ports, jobs, turn, say, get state() { return state; },
    async begin() {
      await say(state.conversation.at(-1)!.text);
      return say("Yes.");
    },
    review: (action = "save") => say("/review " + action + " " + state.map!.pending!.id) };
}

test("the chart rejects missing edges, cycles and tasks or research that do not lead to a decision", () => {
  const empty: Planning = { destination: "Plan", revision: 0, serial: 0, notes: "", questions: [], decisions: [], conversation: [], fog: [] };
  for (const questions of [[source], [{ ...source, kind: "task" as const }], [decision, decision],
    [{ ...decision, blockedBy: ["unknown"] }], [{ ...decision, blockedBy: ["access"] }]]) {
    expect(() => validateChart(empty, draft(questions))).toThrow();
  }
});

test("commands leave the proposed destination open and /back preserves the person's correction", async () => {
  const correction = "Only web subscriptions. Does that include trials?";
  const clarify = { ...draft([]), kind: "clarify", text: "I recommend including trials. Does that work?" };
  const f = fixture(clarify);
  const request = f.state.conversation[0];
  const proposal = f.state.message;
  const opening = await f.say(request.text);
  expect(opening.message).toContain("**Goal and scope**");
  expect(opening.message).toContain("➡️ " + proposal);
  expect(opening.message).toContain("Say yes or tell me what to change");
  expect(opening.map).toMatchObject({ revision: 0, questions: [], decisions: [] });
  for (const command of ["/map", "/next", "/next Paid access"]) {
    expect((await f.say(command)).message).toContain(opening.message);
  }
  expect((await f.turn({ type: "resume" })).message).toBe(opening.message);
  expect(f.state.map).toEqual(opening.map);
  expect(f.state.map!.pending).toBeUndefined();
  expect(f.jobs).toEqual([]);
  const next = await f.say(correction);
  expect(f.jobs).toMatchObject([{ slot: "plan", destination: proposal,
    conversation: [request, { role: "assistant", text: opening.message }, { role: "user", text: correction }] }]);
  expect(next.message).toBe(clarify.text);
  expect((await f.say("/map")).message).toContain(clarify.text);
  expect((await f.turn({ type: "resume" })).message).toBe(clarify.text);
  expect(f.jobs).toHaveLength(1);
  const back = await f.turn({ type: "back" });
  expect(back.map).toBeUndefined();
  expect(back.conversation.filter(m => m.role === "user")).toEqual([request, { role: "user", text: correction }]);
  expect(back.approved).toBeUndefined();
});

test("a chart waits for an exact review command and only unsaved planning can return to the interview", async () => {
  const f = fixture(draft([decision]), draft([decision]));
  const first = await f.begin();
  expect(first.message).toContain(decision.question);
  expect(first.map?.pending?.id).toBeDefined();
  expect(await f.turn({ type: "resume" })).toEqual(first);
  expect((await f.say("/review save " + first.map!.pending!.id + " extra")).map).toEqual(first.map);
  expect((await f.turn({ type: "back" })).phase).toBe("mapping");
  await f.review("discard");
  const second = await f.say("Keep this scope");
  expect(second.map!.pending!.id).not.toBe(first.map!.pending!.id);
  await f.say("/review save " + first.map!.pending!.id);
  expect(f.state.map!.revision).toBe(0);
  await f.review("discard");
  expect(await f.turn({ type: "back" })).toMatchObject({ phase: "question" });
  expect(f.state.map).toBeUndefined();
  expect(f.state.conversation.filter(m => m.role === "user").map(m => m.text))
    .toEqual(["Make it easier to cancel.", "Yes.", "Keep this scope"]);
});

test("a first map carries the prose agreement through retries until the operator saves its replacement", async () => {
  const notes = "Return a receipt only when renewal changes.";
  const priorAgreement = "D1: Access lasts until expiry. D2: " + notes;
  const request = "End access immediately. Keep our receipt policy.";
  const clarify = { ...draft([]), kind: "clarify", text: "For all plans?" };
  const f = fixture({ ...draft([decision]), reopen: ["D1"] }, clarify, { ...draft([decision]), notes },
    ask, { ...answer, text: "End access immediately." }, { ...draft([]), notes, reopen: [decision.id] });
  f.state.agreement = priorAgreement;
  const interview = structuredClone(f.state.conversation);
  const opening = await f.say(request);
  expect(opening.agreement).toBe(priorAgreement);
  expect(f.jobs).toEqual([]);
  expect((await f.say("Yes.")).message).toBe(clarify.text);
  expect(f.state.map!.pending).toBeUndefined();
  expect(f.jobs[1]).toMatchObject({ ...f.jobs[0], validationError: "Only settled questions can be reopened." });
  const draftMap = await f.say("Yes, all plans.");
  expect(f.jobs[2]).toMatchObject({ slot: "plan", priorAgreement, questions: [], decisions: [],
    conversation: [{ role: "user", text: request }, { role: "assistant", text: opening.message }, { role: "user", text: "Yes." },
      { role: "assistant", text: clarify.text }, { role: "user", text: "Yes, all plans." }] });
  expect(draftMap.message).toContain(notes);
  expect((await f.review()).agreement).toBeUndefined();
  expect(f.jobs.at(-1)).toMatchObject({ slot: "grill", notes, prerequisites: [] });
  await f.say("End access immediately.");
  const saved = await f.review();
  expect(saved.conversation).toEqual(interview);
  expect(JSON.parse(saved.agreement!)).toMatchObject({ notes, decisions: [{ text: "End access immediately." }] });
  expect(saved.agreement).not.toContain("D1");
  const amendment = await f.say("Revisit access again.");
  expect(f.jobs.at(-1)).not.toHaveProperty("priorAgreement");
  expect(f.jobs.at(-1)).toMatchObject({ slot: "plan", notes, decisions: [{ id: decision.id }] });
  expect(amendment.message).toContain("Reopen these decisions");
});

test("a rejected chart cannot publish its scout findings on retry", async () => {
  const f = fixture(draft([decision, decision]), { ...draft([]), kind: "clarify" });
  const invoke = f.ports.invoke;
  f.ports.invoke = (job, options) => {
    options?.onSource?.({ kind: "found", text: f.jobs.length ? "Verified retry." : "Rejected attempt.", unresolved: [] });
    return invoke(job, options);
  };
  const corrected = await f.begin();
  expect(f.jobs[1]).toMatchObject({ validationError: expect.stringContaining("unique ID") });
  expect(corrected.sourceFindings).toEqual([{ kind: "found", text: "Verified retry.", unresolved: [] }]);
});

test("a grilling round can ask several questions without settling another ticket", async () => {
  const round = "Q1 Keep access until expiry? I recommend yes.\nQ2 Keep downloads available? I recommend yes.";
  const reply = "Yes to access, no to downloads.";
  const access = { ...decision, question: "What stays available after cancellation?" };
  const other = { ...decision, id: "notice", title: "Notice", question: "Send a confirmation email?" };
  const f = fixture(draft([access, other]), { ...ask, text: round },
    { ...answer, text: "Keep access until expiry without downloads." }, { ...ask, text: other.question });
  await f.begin();
  expect((await f.review()).message).toContain(round);
  await f.say(reply);
  expect(f.jobs.at(-1)).toMatchObject({ slot: "grill", question: access,
    conversation: [{ role: "assistant", text: round }, { role: "user", text: reply }] });
  expect(f.state.map!.decisions).toEqual([]);
  expect((await f.review()).map!.active).toBe(other.id);
  expect(f.jobs.at(-1)).toMatchObject({ slot: "grill", question: other, conversation: [] });
});

test("a large research set stays available to the interview and demo without being printed or replayed", async () => {
  const sources = Array.from({ length: 19 }, (_, i) => ({ ...source, id: "terms-" + i, title: "Terms " + i }));
  const findings = sources.map(({ id }) => ({
    kind: "found", text: id + " protects paid access.", markdown: "Keep access. [1][2][3][4][5][6][7]",
    citations: Array.from({ length: 7 }, (_, i) => "https://example.org/" + id + "/policy-" + i),
  }));
  const access = { ...decision, blockedBy: sources.map(s => s.id) };
  const demo = { ...undo, kind: "prototype-logic" as const, blockedBy: [decision.id, sources[0].id] };
  const f = fixture(draft([...sources, access, demo]), ...findings, ask, answer);
  f.ports.prototype.locate = () => "/private";
  f.ports.prototype.prepare = async (_, brief) => {
    expect(brief).toContain(findings[0].citations[6]);
    expect(brief).toContain(answer.text);
    return { artifact: "demo", report: "Try undo.", commit: "demo" };
  };
  await f.begin();
  const round = await f.review();
  expect(round.message).toBe(ask.text);
  expect(round.map!.conversation).toEqual([{ role: "assistant", text: ask.text }]);
  expect(f.jobs.at(-1)).toMatchObject({ slot: "grill", prerequisites: findings.map(({ citations }) => ({ citations })) });
  const map = (await f.say("/map")).message;
  expect(map).toContain(findings[0].text);
  expect(map).toContain("/research terms-18");
  expect(map).not.toContain("https://");
  const preview = await f.say("Yes.");
  expect(preview.message).toContain(answer.text);
  expect(preview.message).not.toContain(findings[0].text);
  expect(preview.message).not.toContain("https://");
  expect((await f.review()).message).toContain("Try undo.");
});

test("a failed scout cannot replay a saved sibling or pass a blocked question into the spec", async () => {
  const other = { ...source, id: "law", title: "Regulations" };
  const f = fixture(draft([source, other, { ...decision, blockedBy: ["terms", "law"] }]),
    new Error("offline"), { kind: "found", text: "Notice required.", markdown: "Notice required. [1]", citations: ["terms.md"] },
    { kind: "blocked", text: "Missing contract.", markdown: "", citations: [] }, ask);
  await f.begin();
  await expect(f.review()).rejects.toThrow("offline");
  expect(f.state.map!.decisions.map(d => d.id)).toEqual(["law"]);
  expect((await f.turn({ type: "resume" })).message).toContain("Missing contract");
  expect((await f.say("/map")).message).toContain("needs Terms");
  expect((await f.say("/skip No binding contract")).message).toContain("requires a new effort");
  await f.review();
  expect(f.jobs.at(-1)).toMatchObject({ slot: "grill", conversation: [],
    prerequisites: [{ title: "Regulations", citations: ["terms.md"] }, { title: "Terms", kind: "exclude" }] });
  expect((await f.turn({ type: "back" })).phase).toBe("mapping");
});

test("reconciling earlier uncertainty can leave a real question open without a replan loop", async () => {
  const unresolved = ["What about annual plans?"];
  const f = fixture(draft([decision], unresolved), ask, answer, draft([], unresolved));
  await f.begin();
  await f.review();
  await f.say("Keep it.");
  const check = await f.review();
  expect(check.map!.decisions[0].text).toBe(answer.text);
  expect(check.map!.pending!.proposal.type).toBe("chart");
  const open = await f.review();
  expect(open.message).toContain(unresolved[0]);
  expect(open.agreement).toBeUndefined();
  expect((await f.turn({ type: "resume" })).message).toBe(open.message);
  expect(f.jobs.map(job => job.slot)).toEqual(["plan", "grill", "grill", "plan"]);
});

test("new uncertainty blocks spec creation until the person approves a follow-up decision", async () => {
  const next = { ...decision, id: "reminder", title: "Reminder", blockedBy: [decision.id] };
  const f = fixture(draft([decision]), ask, { ...answer, followUp: ["Reminders"] }, draft([next]), ask, answer, { kind: "explain", text: "Use /map to save." });
  await f.begin();
  await f.review();
  await f.say("Yes. We should also discuss reminders.");
  const fog = await f.review();
  expect(fog.message).toContain("Reminders");
  expect(fog.agreement).toBeUndefined();
  await f.say("A reminder when the subscription expires.");
  await f.review();
  expect(f.jobs.at(-1)).toMatchObject({ slot: "grill", question: next, conversation: [], prerequisites: [{ id: "access" }] });
  const decisionDraft = await f.say("Send one.");
  expect(decisionDraft.message).toContain("spec writer");
  expect(decisionDraft.agreement).toBeUndefined();
  expect((await f.say("Yes")).agreement).toBeUndefined();
  const done = await f.review();
  expect(done.phase).toBe("mapped");
  expect(done.approved).toBeUndefined();
  expect(JSON.parse(done.agreement!).decisions).toHaveLength(2);
  expect(done.agreement).not.toContain("We should also discuss reminders.");
});

test("a first demo needs a human turn and a brief for the open design question", () => {
  const job = { slot: "grill" as const, question: decision, destination: "Cancellation", notes: "", prerequisites: [],
    conversation: [{ role: "user" as const, text: "Show me how that works." }] };
  const demo = { kind: "prototype-logic" as const, text: "Compare access dates.", followUp: [] };
  expect(() => validateGrill({ ...job, conversation: [] }, demo)).toThrow("human");
  expect(() => validateGrill(job, { ...demo, text: " " })).toThrow("brief");
  expect(() => validateGrill({ ...job, question: source }, demo)).toThrow("design decision");
});

test("a failed demo request can resume during grilling and only its reviewed verdict settles the question", async () => {
  const demo = { kind: "prototype-ui", text: "Compare two layouts for the last paid day.", followUp: [] };
  const f = fixture(draft([decision]), ask, { ...demo, followUp: ["Offer refunds?"] }, demo, answer);
  f.ports.prototype = {
    async prepare() { return { artifact: "screen", commit: "demo", report: "Compare the dates." }; },
    locate: () => "/private", async verify() {},
  };
  await f.begin();
  await f.review();
  const request = "Show me the cancellation screen before I decide.";
  await expect(f.say(request)).rejects.toThrow("follow-up");
  const resumed = await f.turn({ type: "resume" });
  expect(f.jobs.at(-1)).toMatchObject({ slot: "grill", question: decision,
    conversation: [{ role: "assistant", text: ask.text }, { role: "user", text: request }] });
  expect(resumed.prototype).toMatchObject({ kind: "ui", brief: demo.text });
  await f.turn({ type: "verify", origin: "http://localhost:3000" });
  const pending = await f.say("Keep access until renewal like the first screen.");
  expect(pending.map).toMatchObject({ active: decision.id, questions: [decision], decisions: [] });
  expect(pending.evidence).toBeUndefined();
  expect((await f.review()).evidence).toMatchObject([{ questionId: decision.id, artifact: "screen", verdict: answer.text }]);
});

test("a mapped UI prototype requires verified feedback and a separate review", async () => {
  const f = fixture(draft([{ ...decision, kind: "prototype-ui" }]), { kind: "explain", text: "Use /verify before choosing." }, answer);
  let asset = "first";
  f.ports.prototype = {
    async prepare() { return { artifact: asset, commit: "demo-commit", report: "Try the cancel button." }; },
    locate: id => id === asset ? "/private" : undefined, async verify() {},
  };
  await f.begin();
  await f.review();
  expect((await f.say("Keep it")).discussion?.[1].text).toContain("/verify");
  expect(f.jobs.some(job => job.slot === "grill")).toBe(false);
  await f.turn({ type: "verify", origin: "http://localhost:3000" });
  await f.say("Keep it");
  expect(f.jobs.at(-1)).toMatchObject({
    slot: "grill", prototype: { kind: "ui", artifact: "first", commit: "demo-commit", report: "Try the cancel button." },
    conversation: [{ role: "user", text: "Keep it" }],
  });
  asset = "second";
  await expect(f.review()).rejects.toThrow("changed");
  await f.review("discard");
  const resumed = await f.turn({ type: "resume" });
  expect(resumed.prototype?.artifact).toBe("second");
  expect(resumed.prototype?.verified).toBeUndefined();
  expect(resumed.map!.conversation).toEqual([]);
  expect(resumed.evidence).toBeUndefined();
});

test("a paused prototype stays put until an actual reply needs the artifact", async () => {
  const f = fixture(draft([{ ...decision, kind: "prototype-logic" }]),
    { kind: "pause", text: "We still need to compare the two options.", followUp: [] });
  let demo = "first";
  f.ports.prototype.prepare = async () => ({ artifact: demo, commit: "example", report: "Try both options." });
  f.ports.prototype.locate = id => id === demo ? "/private" : undefined;
  await f.begin();
  await f.review();
  const paused = await f.say("I need to come back later.");
  demo = "second";
  expect(await f.turn({ type: "resume" })).toEqual(paused);
  await expect(f.say("Keep the first option.")).rejects.toThrow("/resume");
  expect(f.jobs.map(j => j.slot)).toEqual(["plan", "grill"]);
  const replacement = await f.turn({ type: "resume" });
  expect(replacement.prototype?.artifact).toBe("second");
  expect(replacement.map!.conversation).toEqual([]);
  expect(replacement.evidence).toBeUndefined();
});

test("a demo that disappears during feedback cannot support a proposed decision", async () => {
  const f = fixture(draft([{ ...decision, kind: "prototype-logic" }]), answer);
  let artifact = "first";
  f.ports.prototype.prepare = async () => ({ artifact, commit: "demo", report: "Try cancellation." });
  f.ports.prototype.locate = id => id === artifact ? "/private" : undefined;
  await f.begin();
  await f.review();
  const invoke = f.ports.invoke;
  f.ports.invoke = (job, options) => {
    artifact = "second";
    return invoke(job, options);
  };
  await expect(f.say("Keep that behavior.")).rejects.toThrow("/resume");
  expect(f.state.map!.pending).toBeUndefined();
  const retry = await f.turn({ type: "resume" });
  expect(retry.prototype!.artifact).toBe("second");
  expect(retry.map!.conversation).toEqual([]);
  expect(retry.evidence).toBeUndefined();
});

test("an interviewer cannot settle a decision on its own opening turn", async () => {
  const f = fixture(draft([decision]), answer);
  await f.begin();
  await expect(f.review()).rejects.toThrow("human response");
  expect(f.state.map!.decisions).toEqual([]);
});

const undo: Question = { id: "undo", kind: "grilling", title: "Undo", question: "When can they undo?", blockedBy: ["access"] };
const channel: Question = { id: "channel", kind: "grilling", title: "Channel", question: "Web only?", blockedBy: [] };

test("resuming a paused interview after reconnect leaves eligible background research alone", async () => {
  const f = fixture(draft([source, { ...decision, blockedBy: [source.id] }, channel]),
    new Error("interrupted"), ask, { kind: "pause", text: "Ask the team about web access.", followUp: [] });
  await f.begin();
  await f.review();
  const paused = await f.say("Stop until the meeting.");
  expect(frontier(paused.map!)).toContainEqual(source);
  f.ports.research = researchPool(f.ports.objects).forTurn(job => f.ports.invoke(job));
  await f.say("/map");
  expect(await f.turn({ type: "resume" })).toEqual(paused);
  expect(f.jobs.map(job => job.slot)).toEqual(["plan", "research", "grill", "grill"]);
});

test("a replacement UI keeps the saved question and requires its own verification after an interruption", async () => {
  const questions: Question[] = [decision, { ...undo, kind: "prototype-ui" }];
  const brief = "Compare disabled undo buttons at expiry.";
  const verdict = "Hide undo at expiry.";
  const f = fixture(draft(questions), ask, answer, { kind: "prototype-ui", text: brief, followUp: [] },
    { kind: "explain", text: "Use /verify first." }, { ...answer, text: verdict });
  const verify = { type: "verify", origin: "http://localhost:3000" } as const;
  const attempts: string[] = [];
  f.ports.prototype = {
    async prepare(_, prompt) {
      attempts.push(prompt);
      if (attempts.length === 2) throw new Error("Interrupted");
      return { artifact: "screen-" + attempts.length, commit: "demo", report: "Try undo." };
    },
    locate: () => "/private", async verify() {},
  };
  await f.begin();
  await f.review();
  await f.say("Keep paid access.");
  const first = await f.review();
  expect((await f.turn(verify)).message).toContain("Variant navigation checked");
  await expect(f.say("Try the disabled state.")).rejects.toThrow("Interrupted");
  expect(f.state.prototype).toEqual({ kind: "ui", brief: attempts[1] });
  expect(f.state.map).toEqual({ ...first.map!, scenario: { kind: "ui", brief } });
  expect(f.state.evidence).toBeUndefined();
  const next = await f.turn({ type: "resume" });
  expect(attempts[1]).toContain(brief);
  expect(attempts[1]).toContain(answer.text);
  expect(attempts[2]).toBe(attempts[1]);
  expect(next.prototype!.artifact).toBe("screen-3");
  expect(next.prototype!.verified).toBeUndefined();
  expect((await f.say("Keep it.")).discussion?.[1].text).toContain("/verify");
  await f.turn(verify);
  const pending = await f.say(verdict);
  expect(f.jobs.at(-1)).toMatchObject({ slot: "grill", question: questions[1], prototype: { artifact: "screen-3" },
    conversation: [{ role: "user", text: verdict }] });
  expect(pending.evidence).toBeUndefined();
  const saved = await f.review();
  expect(saved.map!.scenario).toBeUndefined();
  expect(saved.map!.decisions.map(d => d.text)).toEqual([answer.text, verdict]);
  expect(saved.evidence).toMatchObject([{ artifact: "screen-3", questionId: undo.id, verdict }]);
});

test("missing evidence waits through independent grilling and an unrelated amendment until explicitly retried", async () => {
  const questions = [source, { ...decision, blockedBy: [source.id] }, channel];
  const f = fixture(draft(questions), { kind: "blocked", text: "Missing contract.", markdown: "", citations: [] },
    { ...ask, text: channel.question }, { ...answer, text: "Web only", followUp: ["Which browsers?"] },
    { ...draft([]), notes: "Use the site's existing browser support policy." },
    { kind: "found", text: "Paid until expiry", markdown: "Paid until expiry [1]", citations: ["terms.md"] }, ask);
  await f.begin();
  expect((await f.review()).map!.active).toBe(channel.id);
  const overview = (await f.say("/map")).message;
  expect(overview).toContain("## Waiting\n- Terms");
  expect(overview).toContain("Missing contract.");
  expect(overview).toContain("needs Terms");
  expect(overview).not.toContain("## Ready");
  await f.say("Web only. Which browsers do we support?");
  const amendment = await f.review();
  expect(amendment.message).not.toContain("Saving can start research");
  expect(amendment.message).not.toContain("spec writer");
  const blocked = await f.review();
  expect(frontier(blocked.map!)).toEqual([]);
  expect(blocked.map!.decisions.map(d => d.id)).toEqual([channel.id]);
  expect(blocked.message).toContain("Missing contract.");
  expect(blocked.message).toContain("/resume");
  expect((await f.say("/map")).message).toContain("Missing contract.");
  expect(f.jobs.map(j => j.slot)).toEqual(["plan", "research", "grill", "grill", "plan"]);
  const resumed = await f.turn({ type: "resume" });
  expect(resumed.map!.waiting).toEqual([]);
  expect(resumed.map!.active).toBe(decision.id);
  expect(f.jobs.at(-1)).toMatchObject({ slot: "grill", prerequisites: [{ citations: ["terms.md"] }] });
});

test("resuming a paused evidence question shows progress without retrying or assuming the answer", async () => {
  const pause = { kind: "pause", text: "Still waiting for the renewal clause.", followUp: [] };
  const f = fixture(draft([source, { ...decision, blockedBy: [source.id] }]),
    { kind: "blocked", text: "Missing contract.", markdown: "", citations: [] }, pause, answer, ask);
  await f.begin();
  const waiting = (await f.review()).map!;
  const paused = await f.say("Let me check with the team first.");
  expect(paused.map).toMatchObject({ active: source.id, waiting: waiting.waiting, revision: waiting.revision,
    serial: waiting.serial, decisions: [] });
  expect(paused.map!.pending).toBeUndefined();
  expect(frontier(paused.map!)).toEqual([]);
  const overview = (await f.say("/map")).message;
  expect(overview).toContain(pause.text);
  expect(overview).toContain("needs Terms");
  expect(overview).not.toContain("Use /resume to check again");
  expect(await f.turn({ type: "resume" })).toEqual(paused);
  expect(f.jobs.map(job => job.slot)).toEqual(["plan", "research", "grill"]);
  const reply = "Assume access lasts until renewal.";
  const proposed = await f.say(reply);
  expect(f.jobs.at(-1)).toMatchObject({ slot: "grill", question: source,
    conversation: [...paused.map!.conversation, { role: "user", text: reply }] });
  expect(proposed.map!.paused).toBeUndefined();
  expect(proposed.map!.pending?.proposal).toMatchObject({ type: "decision", decision: { kind: "assumption" } });
  expect((await f.review()).map!.active).toBe(decision.id);
});

test("new evidence in a reviewed question or a changed prerequisite releases a waiting scout", async () => {
  const terms = { ...source, blockedBy: [channel.id] };
  const amended = { ...terms, question: "What does the contract in annual.md promise?" };
  const f = fixture(draft([channel, terms, { ...decision, blockedBy: [terms.id] }]),
    { ...ask, text: channel.question }, { ...answer, text: "Web only" },
    { kind: "blocked", text: "No contract.", markdown: "", citations: [] },
    { ...ask, kind: "replan" }, draft([amended]),
    { kind: "found", text: "Paid until expiry", markdown: "Paid until expiry [1]", citations: ["annual.md"] }, ask);
  await f.begin();
  await f.review();
  await f.say("Web only.");
  const blocked = await f.review();
  expect(validateChart(blocked.map!, { ...draft([]), reopen: [channel.id] }).waiting).toEqual([]);
  const amendment = await f.say("I put the contract in annual.md.");
  expect(amendment.message).toContain(amended.question);
  expect(amendment.map!.waiting).toEqual([{ id: terms.id, reason: "No contract." }]);
  expect((await f.review()).map!.active).toBe(decision.id);
  expect(f.jobs.at(-2)).toMatchObject({ slot: "research", question: amended });
});

test("a failed worker retries without rechecking a sibling that needs a source", async () => {
  const law = { ...source, id: "law", title: "Regulations" };
  const f = fixture(draft([source, law, { ...decision, blockedBy: [source.id, law.id] }]),
    { kind: "blocked", text: "Missing contract.", markdown: "", citations: [] }, new Error("offline"),
    { kind: "found", text: "Notice required.", markdown: "Notice required. [1]", citations: ["law.md"] });
  await f.begin();
  await expect(f.review()).rejects.toThrow("offline");
  const resumed = await f.turn({ type: "resume" });
  expect(resumed.map!.active).toBe(source.id);
  expect(resumed.message).toContain("Missing contract.");
  expect(f.jobs.filter(j => j.slot === "research").map(j => j.question.id)).toEqual(["terms", "law", "law"]);
});

test("an independent prototype starts while its sibling waits for evidence", async () => {
  const demo = { ...channel, kind: "prototype-ui" as const };
  const f = fixture(draft([source, { ...decision, blockedBy: [source.id] }, demo]),
    { kind: "blocked", text: "Missing contract.", markdown: "", citations: [] });
  f.ports.prototype.prepare = async () => ({ artifact: "ui", commit: "demo", report: "Try the new screen." });
  f.ports.prototype.locate = () => "/private";
  await f.begin();
  const started = await f.review();
  expect(started.map!.active).toBe(demo.id);
  expect(started.prototype?.artifact).toBe("ui");
  expect(started.map!.waiting).toEqual([{ id: source.id, reason: "Missing contract." }]);
});

test("an amendment validates the merged dependencies including old research, duplicate IDs and cycles", () => {
  const map: Planning = { destination: "Plan", revision: 1, serial: 1, notes: "", conversation: [], fog: [], decisions: [],
    questions: [source, { ...decision, blockedBy: ["terms"] }, undo] };
  const invalid = [
    draft([decision]), // Would leave the saved research unused.
    draft([{ ...source, blockedBy: ["undo"] }]),
    draft([{ ...undo, blockedBy: ["missing"] }]),
    draft([{ ...undo, blockedBy: ["terms", "terms"] }]),
    draft([undo, undo]),
    { ...draft([]), reopen: ["access"] },
  ];
  for (const patch of invalid) expect(() => validateChart(map, patch)).toThrow();
});

test("removing a saved prerequisite reopens its consumers while reordering preserves them", () => {
  const questions = [undo, { ...decision, blockedBy: ["terms", "channel"] }, channel, source];
  const map: Planning = { destination: "Plan", revision: 5, serial: 5, notes: "", conversation: [], fog: [], questions,
    decisions: questions.map(({ id, title }) => ({ id, title, kind: "answer", text: "Yes", citations: id === "terms" ? ["terms.md"] : [] })) };
  const reordered = draft([{ ...decision, blockedBy: ["channel", "terms"] }]);
  expect(validateChart(map, reordered).decisions).toEqual(map.decisions);
  const revision = draft([{ ...decision, blockedBy: ["terms"] }]);
  expect(validateChart(map, revision).decisions.map(d => d.id)).toEqual(["channel", "terms"]);
});

test("an exclusion stays closed when its prerequisite changes and cannot be revised within the effort", () => {
  const excluded = { id: undo.id, title: undo.title, kind: "exclude" as const, text: "Undo belongs to a later release.", citations: [] };
  const map: Planning = { destination: "Cancel subscriptions", revision: 3, serial: 3, notes: "", conversation: [], fog: [],
    questions: [decision, undo], decisions: [
      { id: decision.id, title: decision.title, kind: "answer", text: answer.text, citations: [] }, excluded,
    ] };
  const reopen = (id: string) => ({ ...draft([]), reopen: [id] });
  const valid = compile(planSchema(map.decisions)).check;
  expect(valid(reopen(undo.id))).toBe(false);
  expect(valid(reopen(decision.id))).toBe(true);
  const noReopens = compile(planSchema([excluded])).check;
  expect(noReopens(draft([]))).toBe(true);
  expect(noReopens(reopen(undo.id))).toBe(false);
  for (const chart of [
    reopen(undo.id),
    draft([{ ...undo, question: "Add a grace period?" }]),
    draft([{ ...undo, blockedBy: [] }]),
  ]) {
    expect(() => validateChart(map, chart)).toThrow("new effort");
  }
  const amended = accept(map, { type: "chart", chart: reopen(decision.id) });
  expect(amended.decisions).toEqual([excluded]);
  expect(frontier(amended)).toEqual([decision]);
  const settled = accept(amended, { type: "decision", decision: map.decisions[0], followUp: [] });
  expect(frontier(settled)).toEqual([]);
});

test("replanning and draft edits keep saved bodies behind a revision-scoped ticket lookup", async () => {
  const receipt = { ...decision, id: "receipt", title: "Receipt", question: "Who gets a receipt?" };
  const open = { ...undo, blockedBy: [decision.id, source.id] };
  const f = fixture(draft([decision, open, receipt], ["Refund timing"]), { kind: "revise", text: "Include admins." }, draft([receipt]));
  const saved = { id: decision.id, title: decision.title, kind: "answer" as const,
    text: answer.text + "\nThe merchant agreement sets the cutoff.", citations: ["policy.md"] };
  f.state.agreement = "Old interview";
  f.state.map = {
    destination: "Cancel", revision: 3, serial: 3, notes: "", fog: [], conversation: [],
    questions: [decision, source, open, channel], waiting: [{ id: source.id, reason: "Missing terms" }],
    decisions: [saved, { id: channel.id, title: channel.title, kind: "exclude", text: "Handled separately.", citations: [] }],
  };
  const invoke = f.ports.invoke;
  f.ports.invoke = async (job, options) => {
    const read = options?.readPlanningTicket;
    if (job.slot === "plan") {
      expect(job.questions).toContainEqual({ id: source.id, title: source.title, kind: source.kind, blockedBy: [], waiting: true });
      expect(job.decisions[1].exclusion).toBe(channel.question + " · Handled separately.");
      expect(job.decisions[0].gist).toBe(answer.text);
      for (const body of [decision.question, "merchant agreement", "policy.md", open.question, source.question, "Missing terms", "Old interview"]) {
        expect(JSON.stringify(job)).not.toContain(body);
      }
      expect(await read!(source.id)).toEqual({ question: source, waiting: "Missing terms" });
      expect(await read!(open.id)).toEqual({ question: open });
      (await read!(decision.id)).decision!.citations.push("invented");
      expect(await read!(decision.id)).toEqual({ question: decision, decision: saved });
      await expect(read!(receipt.id)).rejects.toThrow("No planning ticket");
    }
    return invoke(job, options);
  };
  const amendment = await f.say("Add receipts.");
  expect(amendment.message).toContain(receipt.question);
  expect(amendment.message).toContain("Refund timing");
  expect(amendment.message).not.toContain(answer.text);
  expect(amendment.message).not.toContain("policy.md");
  await f.say("Include admins.");
  expect(JSON.stringify(f.jobs.at(-1))).toContain(receipt.question);
});

test("a new dependency holds the old frontier across a failed survey, /next and review", async () => {
  const f = fixture(draft([decision, undo]), ask, { ...answer, followUp: ["App store rules"] }, new Error("offline"),
    draft([channel, { ...undo, blockedBy: ["access", "channel"] }]), { ...ask, text: channel.question });
  await f.begin();
  await f.review();
  await f.say("Yes. App stores have different rules for undo.");
  await expect(f.review()).rejects.toThrow("offline");
  expect(f.jobs.at(-1)).toMatchObject({ slot: "plan", fog: ["App store rules"], decisions: [{ id: "access" }] });
  await f.say("/next Undo");
  expect(f.jobs).toHaveLength(4);
  const amendment = await f.turn({ type: "resume" });
  expect(amendment.message).toContain("needs Paid access, Channel");
  expect(amendment.message).toContain("Removed from unresolved topics\n- App store rules");
  expect(amendment.map!.questions).toEqual([decision, undo]);
  expect((await f.review()).map!.active).toBe("channel");
  expect(f.jobs.at(-1)).toMatchObject({ slot: "grill", question: channel });
  expect((await f.say("/map")).message).toContain("Current question\nChannel");
});

test("an operator can revise a settled policy and see the affected downstream answers before saving", async () => {
  const terms = { ...decision, blockedBy: [source.id] };
  const wording: Question = { ...decision, id: "wording", title: "Button", kind: "prototype-logic", blockedBy: [undo.id] };
  const patch = { ...draft([terms, channel]), reopen: [terms.id], destination: "Web cancellation" };
  const f = fixture(draft([source, terms, undo, wording, channel]),
    { kind: "found", text: "Paid until expiry", markdown: "Paid until expiry [1]", citations: ["terms.md"] },
    { ...ask, text: channel.question }, { ...answer, text: "Web only" },
    ask, answer, ask, { ...answer, text: "Undo until expiry" }, { ...answer, text: "Use B's undo" },
    patch, patch, ask);
  f.ports.prototype = {
    async prepare() { return { artifact: "example", commit: "demo", report: "Try variant B." }; },
    locate: () => "/private", async verify() {},
  };
  await f.begin();
  await f.review();
  expect(f.state.map!.active).toBe(channel.id);
  for (const reply of ["Web only", "Keep paid access", "Undo until expiry"]) {
    await f.say(reply);
    await f.review();
  }
  await f.say("Keep B");
  const mapped = await f.review();
  expect(mapped.phase).toBe("mapped");
  expect(mapped.evidence).toMatchObject([{ questionId: "wording", commit: "demo", artifact: "example", verdict: "Use B's undo" }]);
  expect(f.jobs.find(job => job.slot === "grill" && job.question.id === "wording")).toMatchObject({
    prototype: { kind: "logic", artifact: "example", commit: "demo", report: "Try variant B." },
    conversation: [{ role: "user", text: "Keep B" }],
  });
  const request = "Change access for annual subscriptions.";
  const edit = await f.say(request);
  expect(f.jobs.at(-1)).toMatchObject({ slot: "plan", conversation: [{ role: "user", text: request }] });
  expect(edit.message).toContain("Plan cancellation. → Web cancellation");
  expect(edit.message).toContain("Reopen these decisions\n- Paid access · Keep paid access until renewal.\n- Undo · Undo until expiry\n- Button · Use B's undo");
  expect(edit.agreement).toBeUndefined();
  const discard = await f.review("discard");
  expect(discard.map!.decisions).toEqual(mapped.map!.decisions);
  expect(discard.evidence).toEqual(mapped.evidence);
  await f.say("Reconsider access for web subscriptions.");
  const revised = await f.review();
  expect(revised.map!.decisions).toMatchObject([{ id: "terms", citations: ["terms.md"] }, { id: "channel", text: "Web only" }]);
  expect(revised.map!.active).toBe("access");
  expect(revised.evidence).toEqual([]);
  expect(revised.message).toBe(ask.text);
  expect(f.jobs.at(-1)).toMatchObject({ slot: "grill", prerequisites: [{ citations: ["terms.md"] }] });
});

test("an invalid replan retries once and preserves the saved decisions and request for /resume", async () => {
  const change = { ...ask, kind: "replan", text: "Confirm undo behavior before handoff." };
  const invalid = draft([{ ...source, kind: "task", title: "Write the specification" }]);
  const f = fixture(draft([decision, undo]), ask, answer, ask, change, invalid, invalid, draft([undo]));
  await f.begin();
  await f.review();
  await f.say("Keep paid time.");
  const saved = (await f.review()).map!;
  const request = "Yes, include undo.";
  const paused = await f.say(request);
  expect(paused.message).toContain("Write the specification must unblock a decision.");
  expect(paused.message).toContain("/resume");
  expect(paused.map).toMatchObject({ revision: saved.revision, serial: saved.serial, questions: saved.questions,
    decisions: saved.decisions, reassess: true,
    conversation: [{ role: "assistant", text: change.text }, { role: "user", text: request }] });
  expect(paused.map!.pending).toBeUndefined();
  const [, first, second] = f.jobs.filter(job => job.slot === "plan");
  expect(second).toEqual({ ...first, validationError: "Write the specification must unblock a decision." });
  const retry = await f.turn({ type: "resume" });
  expect(f.jobs.at(-1)).toEqual(first);
  expect(retry.map!.pending!.proposal).toEqual({ type: "chart", chart: draft([undo]) });
  expect(retry.map!.decisions).toEqual(saved.decisions);
});

test("an edit requested while answering another question goes to map review", async () => {
  const f = fixture(draft([decision, undo]), ask, answer, ask, { ...ask, kind: "replan" },
    draft([{ ...decision, question: "Annual access?" }]), ask);
  await f.begin();
  await f.review();
  await f.say("Yes");
  await f.review();
  const amendment = await f.say("Wait, revisit access for annual subscriptions.");
  expect(amendment.message).toContain("Annual access?");
  expect(amendment.message).toContain("Reopen these decisions");
  expect(amendment.map!.decisions).toHaveLength(1);
  const saved = await f.review();
  expect(saved.map!.active).toBe("access");
  expect(saved.map!.decisions).toEqual([]);
});

test("a person can explicitly assume missing terms, without creating a verified finding", async () => {
  const f = fixture(draft([source, { ...decision, blockedBy: ["terms"] }]),
    { kind: "blocked", text: "No terms", markdown: "", citations: [] }, answer, ask, answer);
  await f.begin();
  expect((await f.review()).message).toContain("explicit assumption");
  const proposed = await f.say("Assume paid access until renewal.");
  expect(proposed.message).toContain("Unverified assumption");
  expect(proposed.map!.decisions).toEqual([]);
  const next = await f.review();
  expect(next.map!.waiting).toEqual([]);
  expect(next.message).toContain("Unverified assumption");
  expect(f.jobs.at(-1)).toMatchObject({ slot: "grill", prerequisites: [{ kind: "assumption", citations: [] }] });
  expect((await f.say("/map")).message).toContain("Assumptions");
  await f.say("Yes");
  expect(JSON.parse((await f.review()).agreement!).decisions[0]).toMatchObject({ kind: "assumption", citations: [] });
});

test("selecting a prototype before a crash cannot turn a reply into feedback", async () => {
  const f = fixture(draft([{ ...decision, kind: "prototype-ui" }]), { kind: "explain", text: "Use /verify before choosing." });
  f.ports.git.base = async () => { throw new Error("interrupted"); };
  await f.begin();
  await expect(f.review()).rejects.toThrow("interrupted");
  expect(f.state.map!.active).toBe(decision.id);
  expect(f.state.prototype).toBeUndefined();
  await expect(f.say("Keep it")).rejects.toThrow("/resume");
  f.ports.git.base = async () => "main";
  f.ports.prototype = {
    async prepare() { return { artifact: "example", commit: "demo", report: "Try variant B." }; },
    locate: () => "/private", async verify() {},
  };
  await f.turn({ type: "resume" });
  expect((await f.say("Keep it")).discussion?.[1].text).toContain("/verify");
  f.state.prototype!.brief = "Unrelated design";
  await expect(f.turn({ type: "verify", origin: "http://localhost:3000" })).rejects.toThrow("/resume");
  await expect(f.say("Keep it")).rejects.toThrow("/resume");
  expect(f.state.map!.conversation).toEqual([]);
  expect(f.jobs.map(j => j.slot)).toEqual(["plan", "discuss"]);
});

test("glossary entries belong to the accepted answer and disappear with a discarded draft", async () => {
  const term = { kind: "term" as const, title: "Cancellation", context: "", body: "Stop renewal at the end of the paid period." };
  const proposed = { ...answer, notes: [term] };
  const f = fixture(draft([decision]), ask, proposed, proposed);
  await f.begin();
  await f.review();
  const pending = await f.say("Yes");
  expect(pending.message).toContain(term.body);
  expect(pending.map!.decisions).toEqual([]);
  expect((await f.review("discard")).map!.decisions).toEqual([]);
  await f.say("Keep that definition.");
  const saved = await f.review();
  expect(saved.map!.decisions[0].notes).toEqual([term]);
  expect(saved.agreement).not.toContain(term.body);
  expect(notesFor(saved)).toEqual([term]);
  const reopened = accept(saved.map!, { type: "chart", chart: { ...draft([]), reopen: [decision.id] } });
  expect(notesFor({ ...saved, map: reopened })).toEqual([]);
});

test("a question leaves the draft intact and a requested edit needs its own review", async () => {
  const revised = { ...decision, title: "Access at expiry" };
  const f = fixture(draft([decision]),
    { kind: "explain", text: "Access determines when cancellation takes effect." },
    { kind: "revise", text: "Make the cutoff explicit." }, draft([revised]), ask);
  const pending = (await f.begin()).map!.pending!;
  const explanation = await f.say("Why does this matter?");
  expect(explanation.discussion?.[1].text).toContain("cancellation");
  expect(explanation.map!.pending).toEqual(pending);
  expect(explanation.map!.revision).toBe(0);
  const change = await f.say("Make the cutoff explicit.");
  expect(change.discussion).toBeUndefined();
  expect(change.map!.pending!.id).not.toBe(pending.id);
  expect(change.message).toContain(revised.title);
  expect(f.jobs.at(-1)).toMatchObject({ slot: "plan" });
  expect((await f.say("/review save " + pending.id)).map!.revision).toBe(0);
  expect((await f.review()).map!.questions).toEqual([revised]);
});

for (const leave of ["back", "say"]) {
  test("leave a mapped demo by " + leave + " without losing the question or claiming a verdict", async () => {
    const question = { ...decision, kind: "prototype-ui" as const };
    const f = fixture(draft([question]),
      ...(leave === "say" ? [{ kind: "leave", text: "Settle the question in conversation." }] : []), answer);
    f.ports.prototype = { async prepare() { return { artifact: "ui", commit: "demo", report: "Try it." }; },
      locate: () => "/private", async verify() { throw new Error("No running demo"); } };
    await f.begin();
    await f.review();
    await expect(f.turn({ type: "verify", origin: "http://localhost:3000" })).rejects.toThrow("No running demo");
    const left = leave === "back" ? await f.turn({ type: "back" }) : await f.say("Can we just discuss it instead?");
    expect(left.prototype).toBeUndefined();
    expect(left.map!.active).toBe(question.id);
    expect(left.map!.decisions).toEqual([]);
    expect((await f.turn({ type: "resume" })).message).toContain(question.question);
    const pending = await f.say("Keep access until expiry.");
    expect(pending.map!.pending?.proposal).toMatchObject({ type: "decision", decision: { kind: "answer" } });
    expect(f.jobs.at(-1)).not.toHaveProperty("prototype");
    expect(f.jobs.at(-1)).toMatchObject({ slot: "grill", question: { kind: "grilling" } });
    const saved = await f.review();
    expect(saved.phase).toBe("mapped");
    expect(saved.evidence).toBeUndefined();
  });
}
