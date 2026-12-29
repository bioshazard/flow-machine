import { expect, test } from "bun:test";
import type { Executor, Job, State } from "../application/ports.ts";
import { open } from "../compose.ts";
import { implement, project, spec, testing, tickets } from "./subscriptions.ts";

function effort(execute: Executor) {
  const fixture = project();
  const jobs: Job[] = [];
  const start = () => open({
    repo: fixture.repo, dir: fixture.dir, id: "routing", model: "scripted", check: [process.execPath, "check.js"],
    executor(job, ...args) {
      jobs.push(job);
      return execute(job, ...args);
    },
  });
  let app = start();
  return {
    jobs, git: fixture.git,
    get app() { return app; },
    reopen() { app.close(); app = start(); },
    say(text: string) { return app.turn({ type: "say", text }); },
    confirmTesting(draft: State) {
      expect(draft.phase).toBe("testing");
      expect(draft.testingId).toBeTruthy();
      return app.turn({ type: "confirmTesting", id: draft.testingId! });
    },
    [Symbol.dispose]() { app.close(); fixture[Symbol.dispose](); },
  };
}

for (const route of ["ticket", "small"] as const) {
  test(route + " delivers the approved assignment without a spec writer or slicer", async () => {
    const text = "Billing-12. Cancel renewal without changing paid access. Verify with check.js.";
    using f = effort(async (job, _instructions, _model, cwd) => {
      switch (job.slot) {
        case "interview": return job.conversation.at(-1)?.text === "Billing-12"
          ? { kind: "question", text: "What does that ticket require?" } : { kind: route, text, testing };
        case "implement":
          expect(job.ticket.body).toBe(text);
          expect(job.spec.body).toBe(text);
          implement(cwd!, "A");
          return { kind: "candidate", text: "Done" };
        case "specReview":
          expect(job.spec.body).toBe(text);
          return { findings: [], question: "", summary: "Meets scope." };
        case "standardsReview": return { findings: [], observations: [], summary: "No violations." };
        default: throw new Error("Unexpected " + job.slot);
      }
    });
    if (route === "small") expect((await f.say("Billing-12")).phase).toBe("question");
    const proposal = await f.say(text);
    expect(proposal).toMatchObject({ route, phase: "approval", spec: { testing } });
    for (const detail of Object.values(testing[0])) expect(proposal.message).toContain(detail);
    expect(proposal.message).toContain(text);
    expect(proposal.message).not.toContain("Proposed tickets");
    expect(f.jobs.every(job => job.slot === "interview")).toBe(true);
    expect(f.git("branch", "--list")).toBe("* main");
    f.reopen();
    const result = await f.app.turn({ type: "approve", revision: proposal.revision!, build: true });
    expect(result.phase).toBe("delivered");
    expect(result.integrated).toHaveLength(1);
    expect(f.jobs.filter(j => j.slot !== "interview").map(j => j.slot).sort())
      .toEqual(["implement", "specReview", "standardsReview"]);
  });
}

test("the first map waits for a scope correction and carries it through a planner clarification", async () => {
  const request = "Plan cancellation across our billing teams.";
  const destination = "Cover all subscription types.";
  const correction = "Only web subscriptions, please.";
  const clarify = "Should the map include refunds?";
  using f = effort(async job => {
    if (job.slot === "interview") return { kind: "wayfinder", text: destination };
    if (job.slot !== "plan") throw new Error("Unexpected " + job.slot);
    const chart = { destination: "", notes: "", questions: [], fog: [], reopen: [] };
    if (job.conversation.at(-1)?.text === correction) return { ...chart, kind: "clarify", text: clarify };
    return { ...chart, kind: "draft", text: "Review web cancellation.", destination: "Web only, no refunds.",
      questions: [{ id: "access", title: "Paid access", kind: "grilling", question: "Keep access?", blockedBy: [] }] };
  });
  const scope = await f.say(request);
  expect(scope.message).toContain(destination);
  expect(scope.map?.pending).toBeUndefined();
  f.reopen();
  expect((await f.app.turn({ type: "resume" })).message).toBe(scope.message);
  expect(f.jobs.map(j => j.slot)).toEqual(["interview"]);
  expect((await f.say(correction)).message).toBe(clarify);
  f.reopen();
  const draft = await f.say("No refunds.");
  expect(f.jobs.map(j => j.slot)).toEqual(["interview", "plan", "plan"]);
  expect(f.jobs.at(-1)).toMatchObject({ destination, conversation: [
    { role: "user", text: request }, { role: "assistant", text: scope.message }, { role: "user", text: correction },
    { role: "assistant", text: clarify }, { role: "user", text: "No refunds." },
  ] });
  expect(draft.message).toContain("Web only, no refunds.");
  expect(draft.map?.pending?.proposal.type).toBe("chart");
  expect(f.app.tickets.list()).toEqual([]);
});

test("a saved map survives a failed spec call without replaying the interview or authorizing delivery", async () => {
  const decision = "Keep paid access. Exclude refunds.";
  const question = { id: "access", title: "Paid access", kind: "grilling", question: "Keep access until expiry?", blockedBy: [] };
  let first = true;
  using f = effort(async (job, _instructions, model) => {
    switch (job.slot) {
      case "interview": return { kind: "wayfinder", text: "Plan cancellation across teams." };
      case "plan":
        expect(job.questions).toEqual([]);
        return { kind: "draft", text: "Confirm questions", destination: "", reopen: [], notes: "", fog: [], questions: [question] };
      case "grill":
        expect(model).toBe("reselected");
        return job.conversation.length
          ? { kind: "answer", text: decision, followUp: [] }
          : { kind: "ask", text: question.question, followUp: [] };
      case "spec":
        expect(job.agreement).toContain(decision);
        expect(job.conversation).toHaveLength(1);
        if (first) { first = false; throw new Error("offline"); }
        return spec;
      case "slice": return { tickets };
      default: throw new Error("Unexpected worker");
    }
  });
  await f.say("We have several planning sessions ahead.");
  const draft = await f.say("Yes, across teams.");
  expect(draft).toMatchObject({ phase: "mapping", route: "wayfinder" });
  f.reopen();
  f.app.setModel("reselected");
  const grill = await f.say("/review save " + draft.map!.pending!.id);
  expect(grill.message).toContain(question.question);
  const answer = await f.say("Support confirmed it yesterday. Keep access until expiry, no refunds.");
  await expect(f.say("/review save " + answer.map!.pending!.id)).rejects.toThrow("offline");
  expect(f.app.state()).toMatchObject({ phase: "mapped", agreement: expect.stringContaining(decision) });
  f.reopen();
  const tests = await f.app.turn({ type: "resume" });
  expect(tests.revision).toBeUndefined();
  expect(tests.tickets).toBeUndefined();
  f.reopen();
  expect(await f.app.turn({ type: "resume" })).toMatchObject({ phase: "testing", testingId: tests.testingId });
  expect(f.jobs.at(-1)?.slot).toBe("spec");
  const result = await f.confirmTesting(tests);
  expect(result).toMatchObject({ phase: "approval", route: "wayfinder", spec, tickets, map: { revision: 2 } });
  expect(result.approved).toBeUndefined();
  expect(f.jobs.map(job => job.slot)).toEqual(["interview", "plan", "grill", "grill", "spec", "spec", "slice"]);
  expect(JSON.stringify(f.jobs.slice(4))).not.toContain("Support confirmed it yesterday");
  expect(JSON.stringify(f.jobs.at(-1))).not.toContain(decision);
  expect(f.git("branch", "--list")).toBe("* main");
});

test("an ordinary draft resumes at the failed stage, including an invalid breakdown", async () => {
  const request = "Plan cancellation and undo.";
  const agreement = "Keep access through expiry.";
  let offline = true;
  let cycle = true;
  using f = effort(async job => {
    switch (job.slot) {
      case "interview": return { kind: "spec", text: agreement };
      case "spec":
        if (offline) { offline = false; throw new Error("offline"); }
        return spec;
      case "slice":
        if (cycle) { cycle = false; return { tickets: [{ ...tickets[0], dependsOn: ["A"] }] }; }
        return { tickets };
      default: throw new Error("Unexpected build");
    }
  });
  await expect(f.say(request)).rejects.toThrow("offline");
  f.reopen();
  const conversation = [{ role: "user", text: request }];
  expect(f.app.state()).toMatchObject({ phase: "drafting", agreement, conversation });
  const tests = await f.app.turn({ type: "resume" });
  await expect(f.confirmTesting(tests)).rejects.toThrow("Cyclic ticket");
  f.reopen();
  expect(f.app.state()).toMatchObject({ phase: "slicing", agreement, conversation, spec, base: f.git("rev-parse", "HEAD") });
  expect(f.app.state().tickets).toBeUndefined();
  expect(f.app.state().revision).toBeUndefined();
  const result = await f.app.turn({ type: "resume" });
  expect(result).toMatchObject({ phase: "approval", spec, tickets });
  expect(result.approved).toBeUndefined();
  expect(f.jobs.map(j => j.slot)).toEqual(["interview", "spec", "spec", "slice", "slice"]);
  expect(f.jobs[1]).toEqual(f.jobs[2]);
  expect(f.jobs[3]).toMatchObject({ slot: "slice", conversation, spec });
  expect(f.jobs[3]).toEqual(f.jobs[4]);
});

test("testing confirmation cannot start slicing after the checkout changes", async () => {
  using f = effort(async job => {
    if (job.slot === "interview") return { kind: "spec", text: spec.title };
    if (job.slot === "spec") return spec;
    throw new Error("Unexpected " + job.slot);
  });
  const draft = await f.say(spec.title);
  f.git("commit", "--allow-empty", "-qm", "Project moved");
  await expect(f.confirmTesting(draft)).rejects.toThrow("project changed");
  expect(f.app.state()).toMatchObject({ phase: "testing", testingId: draft.testingId });
  expect(f.jobs.map(j => j.slot)).toEqual(["interview", "spec"]);
});

test("a saved prose agreement can change policy without reopening its labels as map decisions", async () => {
  const access = "D1: Keep access through expiry.";
  const receipt = "D2: Give a receipt only when renewal changes.";
  const undo = "D3: Undo restores renewal before expiry.";
  const prior = [access, receipt, undo].join(" ");
  const revised = ["D1: End access immediately.", receipt, "D3: Undo restores access and renewal before expiry."].join(" ");
  const request = "Stop access immediately. Which other decisions need another look?";
  using f = effort(async job => {
    switch (job.slot) {
      case "interview":
        if (!job.agreement) return { kind: "spec", text: prior };
        if (job.conversation.at(-1)?.text === request) return { kind: "question", text: "Should undo restore access too?" };
        return { kind: "spec", text: revised };
      case "spec": return { ...spec, body: job.agreement };
      case "slice": return { tickets: [{ ...tickets[0], body: job.spec.body }] };
      default: throw new Error("Unexpected " + job.slot);
    }
  });
  const initial = await f.say("Plan cancellation, receipts and undo.");
  const first = await f.confirmTesting(initial);
  await f.app.turn({ type: "approve", revision: first.revision!, build: false });
  f.reopen();
  const question = await f.say(request);
  expect(question.phase).toBe("question");
  expect(question.approved).toBeUndefined();
  f.reopen();
  await expect(f.app.turn({ type: "approve", revision: first.revision!, build: true })).rejects.toThrow("Stale approval");
  const edited = await f.say("Yes, until the original expiry. Leave receipts alone.");
  expect(edited.testingId).not.toBe(initial.testingId);
  await expect(f.confirmTesting(initial)).rejects.toThrow("Stale testing confirmation");
  const next = await f.confirmTesting(edited);
  expect(f.jobs.slice(3).map(j => j.slot)).toEqual(["interview", "interview", "spec", "slice"]);
  for (const job of f.jobs.slice(3, 5)) expect(job).toMatchObject({ agreement: prior, hasMap: false });
  expect(next).toMatchObject({ phase: "approval", agreement: revised, tickets: [{ body: revised }] });
  expect(next.map).toBeUndefined();
  expect(next.revision).not.toBe(first.revision);
  expect(next.approved).toBeUndefined();
  expect(f.git("branch", "--list")).toBe("* main");
});

test("an interrupted plan question suspends approval until the same interview completes", async () => {
  let interrupted = false;
  const why = "Why keep access?";
  const reason = "The customer paid for the whole month.";
  using f = effort(async job => {
    if (job.slot === "discuss") return { kind: "explain", text: "Your earlier request still needs a reply." };
    if (job.slot !== "interview") throw new Error("Unexpected job: " + job.slot);
    if (!job.plan) return { kind: "ticket", text: "Stop renewal and keep access until expiry.", testing };
    expect(job.plan).toBe("planned");
    if (!interrupted) { interrupted = true; throw new Error("interrupted"); }
    if (job.conversation.at(-1)?.text === why) return { kind: "explain", text: reason };
    expect(job.conversation.slice(-3).map(m => m.text)).toEqual([why, reason, "And after expiry?"]);
    return { kind: "explain", text: "Access ends." };
  });
  const proposal = await f.say("Stop renewal at expiry.");
  const build = { type: "approve", revision: proposal.revision!, build: true } as const;
  const saved = await f.app.turn({ ...build, build: false });
  await expect(f.say(why)).rejects.toThrow("interrupted");
  f.reopen();
  expect(f.app.state().revision).toBeUndefined();
  await expect(f.app.turn(build)).rejects.toThrow("Stale approval");
  const question = await f.say("Where did we stop?");
  expect(question.phase).toBe("interviewing");
  expect(question.discussion?.[1].text).toContain("earlier request");
  expect(question.approved).toBeUndefined();
  f.reopen();
  const resumed = await f.app.turn({ type: "resume" });
  expect(f.jobs.at(-1)).toEqual(f.jobs.at(-3));
  expect(resumed).toMatchObject(saved);
  f.reopen();
  const { discussion, ...unchanged } = await f.say("And after expiry?");
  expect(discussion?.map(m => m.text)).toEqual(["And after expiry?", "Access ends."]);
  expect(unchanged).toEqual(saved);
  f.git("commit", "--allow-empty", "-qm", "Project moved");
  await expect(f.app.turn(build)).rejects.toThrow("project changed");
});

test("a saved plan keeps its settlement through a spec edit, a ticket split, and a reviewed policy amendment", async () => {
  const destination = "Plan cancellation for web subscriptions.";
  const citations = ["terms.md#paid-access"];
  const terms = { id: "terms", title: "Terms", kind: "research", question: "What is prepaid?", blockedBy: [] };
  const policy = { id: "policy", title: "Access", kind: "grilling", question: "Keep access?", blockedBy: ["terms"] };
  const split = [tickets[0], { ...tickets[1], title: "Offer undo before expiry" },
    { ...tickets[1], id: "B2", title: "Test undo at expiry", dependsOn: ["B"] }];
  const chart = { kind: "draft", text: "Confirm scope", destination: "", notes: "Web only", fog: [], reopen: [], questions: [terms, policy] };
  let interrupted = true;
  using f = effort(async job => {
    switch (job.slot) {
      case "interview":
        if (!job.agreement) return { kind: "wayfinder", text: destination };
        if (job.conversation.at(-1)?.text === "Clarify verification.") return { kind: "spec", text: "Mention tests." };
        if (job.conversation.at(-1)?.text === "What if access ends immediately?") {
          return { kind: "explain", text: "We would need to reopen the access decision." };
        }
        if (job.conversation.at(-1)?.text === "Do that.") {
          return { kind: "wayfinder", text: "Revisit immediate termination of access." };
        }
        if (interrupted) { interrupted = false; throw new Error("interrupted"); }
        return { kind: "reslice", text: "Split B." };
      case "plan": return job.questions.length ? { ...chart, questions: [], reopen: ["policy"] } : chart;
      case "research": return { kind: "found", text: "Prepaid until expiry.", markdown: "Prepaid until expiry. [1]", citations };
      case "grill": return job.conversation.length ? { kind: "answer", text: "Keep access.", followUp: [] }
        : { kind: "ask", text: policy.question, followUp: [] };
      case "spec": return spec;
      case "slice": return { tickets: job.conversation.at(-1)?.text === "Split B." ? split : tickets };
      default: throw new Error("Unexpected build");
    }
  });
  await f.say(destination);
  const draft = await f.say("Yes, web subscriptions only.");
  await f.say("/review save " + draft.map!.pending!.id);
  const decision = await f.say("Yes.");
  const first = await f.confirmTesting(await f.say("/review save " + decision.map!.pending!.id));
  await f.app.turn({ type: "approve", revision: first.revision!, build: false });
  f.reopen();
  const revised = await f.confirmTesting(await f.say("Clarify verification."));
  expect(revised.map).toEqual(first.map);
  expect(revised.agreement).toContain(citations[0]);
  expect(f.jobs.filter(j => j.slot === "spec").map(j => j.agreement)).toEqual([first.agreement!, first.agreement!]);
  expect(revised.approved).toBeUndefined();
  expect(revised.revision).not.toBe(first.revision);
  await f.app.turn({ type: "approve", revision: revised.revision!, build: false });
  f.reopen();
  await expect(f.say("Split B.")).rejects.toThrow("interrupted");
  f.reopen();
  expect(f.app.state().phase).toBe("interviewing");
  expect(f.app.state().approved).toBeUndefined();
  await expect(f.app.turn({ type: "approve", revision: revised.revision!, build: true })).rejects.toThrow("Stale approval");
  const result = await f.app.turn({ type: "resume" });
  expect(f.jobs.slice(-3).map(j => j.slot)).toEqual(["interview", "interview", "slice"]);
  expect(f.jobs.at(-2)).toEqual(f.jobs.at(-3));
  expect(f.jobs.at(-1)).toMatchObject({ previous: tickets, references: [{ title: terms.title, citations }] });
  expect(result).toMatchObject({ phase: "approval", spec, tickets: split, map: first.map, agreement: first.agreement });
  expect(result.message).toContain("Scope unchanged.");
  expect(result.message).toContain("Added “Test undo at expiry”.");
  expect(result.previous).toBeUndefined();
  expect(result.approved).toBeUndefined();
  expect(result.revision).not.toBe(revised.revision);
  await expect(f.app.turn({ type: "approve", revision: revised.revision!, build: true })).rejects.toThrow("Stale approval");
  await f.say("What if access ends immediately?");
  f.reopen();
  const amend = await f.say("Do that.");
  expect(f.jobs.at(-2)).toMatchObject({ slot: "interview", hasMap: true, agreement: first.agreement });
  expect(f.jobs.at(-1)).toMatchObject({ slot: "plan", destination, conversation: [
    { role: "assistant", text: "Revisit immediate termination of access." }, { role: "user", text: "Do that." },
  ] });
  expect(amend.map!.decisions).toEqual(first.map!.decisions);
  const reopened = await f.say("/review save " + amend.map!.pending!.id);
  expect(reopened).toMatchObject({ phase: "mapping", map: { destination, active: policy.id, decisions: [first.map!.decisions[0]] } });
  expect(reopened.revision).toBeUndefined();
  expect(f.jobs.filter(j => j.slot === "research")).toHaveLength(1);
  expect(f.git("branch", "--list")).toBe("* main");
}, 20_000);

test("an interview cannot invent a demo decision or skip a direct assignment’s test proposal", async () => {
  const results = [
    { kind: "spec", text: "Write it up.", verdict: "Keep A." },
    { kind: "small", text: "Ship A.", testing: [] },
  ];
  using f = effort(async () => results.shift());
  await expect(f.say("Plan cancellation.")).rejects.toThrow("No current prototype");
  await expect(f.say("Cancel renewal.")).rejects.toThrow("Propose how to test");
  expect(f.jobs.map(j => j.slot)).toEqual(["interview", "interview"]);
  expect(f.app.state().revision).toBeUndefined();
});
