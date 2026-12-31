import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { backend } from "../adapters/acp.ts";
import type { Executor, Job } from "../application/ports.ts";
import { open } from "../compose.ts";
import { implement, project, spec, testing, tickets } from "./subscriptions.ts";
import { commandName } from "./command-name.ts";

function client(p: ReturnType<typeof project>, executor: Executor) {
  const provider = backend([{ id: "workflow", name: "Workflow", images: false }], options =>
    open({ ...options, dir: p.dir, executor, check: ["true"] }));
  const signal = new AbortController().signal;
  let resume = false;
  // A new ACP connection on every message forces recovery from SQLite.
  return async (input: string, choose?: (options: string[]) => string) => {
    const app = await provider.open({ id: "billing", cwd: p.repo, resume, signal, emit() {} });
    resume = true;
    let text = "";
    try {
      await app.prompt({ input, images: [], signal, write(chunk) { text += chunk; },
        choose: choose && (async (_, values) => choose(values.map(v => v.value))) });
      return text;
    } finally { await app.close(); }
  };
}

function readDraft(message: string) {
  const link = message.match(/\[Review full draft\]\(<(file:[^>]+)>\)/);
  if (!link) throw new Error("Missing full draft link in " + message);
  return readFileSync(new URL(link[1]), "utf8").trimEnd();
}

test("asking why preserves the prototype proposal for a separate build approval and spec review", async () => {
  using p = project();
  const calls: string[] = [];
  const delivery: Job[] = [];
  const say = client(p, async (job, _, _model, cwd) => {
    calls.push(job.slot);
    if (job.slot === "interview") {
      if (job.conversation.length === 1) return { kind: "prototype-logic", text: "How does undo work?" };
      if (job.conversation.at(-1)?.text === "Why?") {
        expect(job.plan).toBe("approval");
        return { kind: "explain", text: "Undo restores renewal while the subscription is still active." };
      }
      expect(job.prototype?.brief).toBe("How does undo work?");
      if (job.conversation.at(-1)?.text === "What does this button do?") {
        return { kind: "question", text: "It restores renewal.", verdict: "" };
      }
      if (job.conversation.at(-1)?.text === "What else?") return { kind: "spec", text: "Skip ahead.", verdict: " " };
      expect(job.conversation.at(-2)?.text).toBe("It restores renewal.");
      expect(job.conversation.at(-1)?.text).toBe("Keep undo until expiry.");
      expect(JSON.stringify(job)).not.toMatch(/wayfinder-prototype|logic-prototype.html|transitions/);
      return { kind: "small", testing, verdict: "Keep undo until expiry.", text: "Allow undo until the paid period ends." };
    }
    if (job.slot === "implement") {
      delivery.push(job);
      implement(cwd!, "B");
      return { kind: "candidate", text: "Restore renewal before expiry." };
    }
    if (job.slot === "specReview" || job.slot === "standardsReview") {
      delivery.push(job);
      return { summary: "Undo reviewed.", findings: [], ...(job.slot === "standardsReview" ? { observations: [] } : { question: "" }) };
    }
    if (job.slot !== "logic") throw new Error("Unexpected job " + job.slot);
    expect(job).toEqual({ slot: "logic", brief: "How does undo work?" });
    return {
      title: "Undo cancellation", question: "Should undo restore automatic renewal?",
      states: ["Cancelled", "Active"].map(name => ({ name, fields: [{ label: "Status", value: name }] })),
      actions: ["Undo"], transitions: [{ from: "Cancelled", action: "Undo", to: "Active", feedback: "Renewal restored" }],
      scenarios: [{ title: "Restore", description: "Undo before the end of the month.", steps: ["Undo"] }],
    };
  });
  const demo = await say("Show me how cancellation works.");
  const url = new URL(demo.match(/<(file:[^>]+)>/)![1]);
  expect(readFileSync(url, "utf8")).toContain("Renewal restored");
  expect(await say("/status")).toBe(demo);
  expect(await say("/build stale")).toContain("No action taken");
  const answer = await say("What does this button do?");
  expect(answer).toContain("It restores renewal.");
  expect(answer).toContain(url.href);
  expect(answer).not.toContain("/build ");
  await expect(say("What else?")).rejects.toThrow("A prototype needs a decision");
  expect(await say("/status")).toBe(answer);
  const proposal = await say("Keep undo until expiry.");
  expect(proposal).not.toContain("What does this button do?");
  expect(proposal).toContain("/build ");
  expect(proposal).toContain(url.href);
  expect(await say("/status")).toContain(url.href);
  expect(calls).toEqual(["interview", "logic", "interview", "interview", "interview"]);
  expect(p.git("rev-parse", "HEAD")).toBe(p.base);
  expect(p.git("branch", "--list", "wayfinder/*")).toBe("");

  const commit = p.git("branch", "--list", "wayfinder-prototype/*", "--format=%(objectname)");
  const revision = commandName(proposal, "build");
  expect(proposal).toContain(commit.slice(0, 10));
  expect(proposal).not.toContain(commit);
  expect(proposal).not.toContain("sha256:");
  const ids = await say("/ids");
  expect(ids).toContain(p.base);
  const explanation = await say("Why?", () => { throw new Error("A question must not reopen approval."); });
  expect(explanation).toContain("Undo restores renewal");
  expect(await say("/status")).toBe(proposal);
  expect(calls.slice(5)).toEqual(["interview"]);
  expect(await say("/build " + revision)).toContain("/reviews");
  expect(await say("/reviews")).toContain("Undo reviewed.");
  const worker = delivery.find(job => job.slot === "implement")!;
  expect(await say("/tickets delivery " + worker.ticket.id)).toContain(url.href);
  expect(worker.evidence).toMatchObject([{ kind: "logic", commit, artifact: expect.stringMatching(/^sha256:/),
    verdict: "Keep undo until expiry." }]);
  expect(worker.approved.revision).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(ids).toContain("`" + revision + "` · `" + worker.approved.revision + "`");
  const review = delivery.find(job => job.slot === "specReview")!;
  expect(review).toMatchObject({
    tickets: [worker.ticket], evidence: worker.evidence, approved: { revision: worker.approved.revision, build: true },
  });
  const reports = await say("/reviews");
  expect(reports).toContain(review.head.slice(0, 10));
  expect(reports).not.toContain(review.head);
  expect(await say("/ids")).toContain(review.head);
  expect(delivery.find(job => job.slot === "standardsReview")).not.toHaveProperty("evidence");
});

test("saving a meeting agenda leaves the lead unconfirmed and dependent work on hold across reconnects", async () => {
  using p = project();
  const destination = "Plan an after-school bus trial for next fall.";
  const lead = { id: "lead", title: "Trial lead", kind: "grilling", question: "Who agreed to lead?", blockedBy: [] };
  const rules = { id: "rules", title: "Local rules", kind: "research", question: "Which rules apply?", blockedBy: ["lead"] };
  const survey = { id: "survey", title: "Family survey", kind: "task", question: "Who needs a ride?", blockedBy: ["lead"] };
  const agenda = "Meeting agenda: offer to coordinate and ask the group to confirm a lead.";
  const report = "We met. Jo agreed to lead.";
  const confirmed = "Jo is the confirmed lead.";
  const calls: string[] = [];
  const say = client(p, async job => {
    calls.push(job.slot);
    switch (job.slot) {
      case "interview": return { kind: "wayfinder", text: destination };
      case "plan": return { kind: "draft", text: "Review the trial map.", destination, notes: "", fog: [], reopen: [],
        questions: [lead, rules, survey, { id: "route", title: "Route", kind: "grilling",
          question: "Which route should we try?", blockedBy: ["rules", "survey"] }] };
      case "grill":
        if (job.question.id === survey.id) {
          expect(job.prerequisites).toMatchObject([{ id: lead.id, kind: "answer", text: confirmed }]);
          expect(job.conversation).toEqual([]);
          return { kind: "ask", text: survey.question, followUp: [] };
        }
        expect(job.question.id).toBe(lead.id);
        if (!job.conversation.length) return { kind: "ask", text: lead.question, followUp: [] };
        if (job.conversation.at(-1)?.text !== report) return { kind: "pause", text: agenda, followUp: [], notes: [] };
        expect(job.conversation.at(-2)?.text).toContain(agenda);
        return { kind: "answer", text: confirmed, followUp: [] };
      case "research":
        expect(job.prerequisites).toMatchObject([{ id: lead.id, kind: "answer", text: confirmed }]);
        return { kind: "found", text: "Use approved stops.", markdown: "Use approved stops. [1]", citations: ["rules.md"] };
      default: throw new Error("Unexpected " + job.slot);
    }
  });
  expect(await say("Help me prepare for the schools meeting.")).toContain(destination);
  const trial = await say("Yes, let's map the trial.");
  expect(trial).toContain("`save`");
  expect(trial).toContain("/map full");
  const full = readDraft(trial);
  for (const detail of [destination, lead.question, rules.question, survey.question, "Which route should we try?"]) {
    expect(full).toContain(detail);
  }
  expect(await say("/status")).toBe(trial);
  expect(await say("/map")).toBe(trial);
  expect(await say("/resume")).toBe(trial);
  expect(await say("/map full")).toContain(full);
  expect(await say("/tickets")).toContain("No saved tickets");
  expect(calls).toEqual(["interview", "plan"]);
  expect(await say("save")).toContain(lead.question);
  const pause = await say("I can offer to lead. Save my agenda and stop until the group meets.");
  expect(pause).toContain(agenda);
  expect(pause).toContain("still open");
  expect(pause).not.toContain("/review save");
  expect(await say("/status")).toContain(agenda);
  const map = await say("/map");
  expect(map).toContain(lead.question);
  expect(map).toContain(agenda);
  expect(map).toContain("needs " + lead.title);
  expect(map).not.toMatch(/## Decisions so far|## Assumptions/);
  expect(await say("/tickets decision lead")).toContain("Trial lead · open");
  expect(await say("/resume")).toContain(agenda);
  expect(calls).toEqual(["interview", "plan", "grill", "grill"]);

  const draft = await say(report);
  expect(draft).toContain(confirmed);
  expect(draft).toContain("Saving closes this question");
  expect(draft).toContain("Saving can start research");
  const answer = readDraft(draft);
  expect(answer).toContain(lead.question);
  expect(answer).toContain(confirmed);
  expect(await say("/map full")).toContain(answer);
  expect(await say("/tickets decision lead")).toContain("Trial lead · open");
  expect(calls.slice(4)).toEqual(["grill"]);
  const name = commandName(draft, "review save");
  expect(commandName(draft, "review discard")).toBe(name);
  expect(draft).not.toContain("sha256:");
  expect(await say("/status")).toBe(draft);
  expect(await say("/build " + name)).toContain("No action taken");
  const stale = await say("/review save outdated-jellyfish");
  expect(stale).toContain("no longer current");
  expect(stale).not.toContain("/review save");
  expect(await say("/map")).toBe(draft);
  const save = "/review save " + name;
  expect(await say(save)).toContain(survey.question);
  expect(calls.slice(5)).toEqual(["research", "grill"]);
  expect(await say("/tickets decision lead")).toContain(confirmed);
  expect(await say("/map")).not.toContain(agenda);
}, 20_000);

test("saving one answer stops at a new map draft, which can be discussed or discarded after reconnect", async () => {
  using p = project();
  const question = { id: "access", title: "Access", kind: "grilling", question: "Keep access until expiry?", blockedBy: [] };
  const calls: string[] = [];
  const say = client(p, async job => {
    calls.push(job.slot);
    switch (job.slot) {
      case "interview": return { kind: "wayfinder", text: "Plan cancellation." };
      case "plan": return { kind: "draft", text: "Settle access.", destination: "", notes: "", reopen: [],
        questions: [question], fog: job.decisions.length ? [] : ["When paid access ends"] };
      case "grill": return job.conversation.length
        ? { kind: "answer", text: "Keep access through expiry.", followUp: [] }
        : { kind: "ask", text: question.question, followUp: [] };
      case "discuss": return { kind: "present", text: "Review this draft." };
      default: throw new Error("Unexpected " + job.slot);
    }
  });
  await say("Plan cancellation.");
  await say("Yes.");
  await say("save");
  const answer = await say("Yes, until expiry.");
  const amendment = await say("save");
  const name = commandName(amendment, "review discard");
  expect(name).not.toBe(commandName(answer, "review save"));
  expect(readDraft(amendment)).toContain("Removed from unresolved topics\n- When paid access ends");
  expect(amendment).toContain("Saving sends these decisions to the spec writer");
  expect(await say("/review save " + commandName(answer, "review save"))).toContain("no longer current");
  expect(await say("/status")).toBe(amendment);
  expect(await say("yes")).toBe(amendment);
  expect(await say("What would save do?")).toBe(amendment);
  expect(await say("/review discard " + name)).toContain("Draft discarded");
  expect(await say("/tickets decision access")).toContain("Keep access through expiry.");
  expect(calls).toEqual(["interview", "plan", "grill", "grill", "plan", "discuss", "discuss"]);
});

test("a question preserves the saved plan and research across reconnects until a ticket split retires the revision", async () => {
  using p = project();
  const calls: string[] = [];
  const say = client(p, async (job, _, model, _cwd, _signal, _meter, policy) => {
    calls.push(job.slot);
    expect(model).toBe("gpt-6.3-astra");
    switch (job.slot) {
      case "interview":
        if (!job.agreement) return { kind: "wayfinder", text: "Settle cancellation policy" };
        expect(job.agreement).toContain(p.base);
        if (job.conversation.at(-1)?.text === "Why does undo depend on cancellation?") {
          expect(job.plan).toBe("planned");
          expect(job.conversation.some(m => m.text.includes(tickets[1].title))).toBe(true);
          return { kind: "explain", text: "Undo needs a scheduled cancellation to reverse." };
        }
        return { kind: "reslice", text: "Split the undo ticket" };
      case "plan": return { kind: "draft", destination: "", reopen: [], text: "Access and billing", fog: [], notes: "", questions: [
        { id: "terms", kind: "research", title: "Current terms", question: "What ends access today?", blockedBy: [] },
        { id: "policy", kind: "grilling", title: "Cancellation", question: "When should access end?", blockedBy: ["terms"] },
      ] };
      case "research":
        expect(policy?.reasoning).toBe("high");
        return { kind: "found", text: "Access lasts to expiry.", markdown: "Access lasts to expiry. [1]", citations: ["subscription.js@" + p.base] };
      case "grill":
        expect(job.prerequisites[0].text).toBe("Access lasts to expiry.");
        return job.conversation.length ? { kind: "answer", text: "Continue access through expiry.", followUp: [] }
          : { kind: "ask", text: "Keep access until expiry?", followUp: [] };
      case "spec":
        expect(job.agreement).toContain(p.base);
        expect(job.agreement).toContain("Continue access through expiry.");
        return spec;
      case "slice":
        expect(job.references).toEqual([{ title: "Current terms", citations: ["subscription.js@" + p.base] }]);
        if (job.previous) {
          expect(job.conversation.at(-1)).toEqual({ role: "assistant", text: "Split the undo ticket" });
          expect(job.conversation.some(m => m.text.includes("Why does undo"))).toBe(false);
        }
        return { tickets: job.previous ? [tickets[0], { ...tickets[1], id: "B1" },
          { ...tickets[1], id: "B2", title: "Reject undo at expiry" }] : tickets };
      default: throw new Error("Unauthorized build");
    }
  });
  const reviews: string[][] = [];
  function choose(options: string[]) {
    reviews.push(options);
    return options.includes("confirm") ? "confirm" : "plan";
  }
  expect(await say("Plan cancellation.", choose)).toContain("Settle cancellation policy");
  expect(reviews).toHaveLength(0);
  const chart = await say("Yes, start with policy.", choose);
  expect(chart).toContain("/review save ");
  expect(reviews).toEqual([]);
  const round = await say("save", choose);
  expect(round).toContain("Keep access until expiry?");
  expect(round).toContain("`/research`");
  expect(round).not.toContain(p.base);
  expect(await say("/map")).toContain("/research terms");
  expect(await say("/research terms")).toContain("subscription.js@" + p.base);
  const answer = await say("Yes, through expiry.", choose);
  expect(answer).toContain("Continue access through expiry.");
  expect(reviews).toEqual([]);
  expect(calls).toEqual(["interview", "plan", "research", "grill", "grill"]);
  const saved = await say("save", choose);
  expect(saved).toContain("Plan saved. No work started.");
  expect(reviews).toEqual([["discuss", "confirm"], ["revise", "plan", "build"]]);
  expect(calls).toEqual(["interview", "plan", "research", "grill", "grill", "spec", "slice"]);
  const status = await say("/status");
  expect(status).toContain(spec.title);
  expect(status).toContain(tickets[1].title);
  const old = commandName(status, "build");
  expect(status).not.toContain("sha256:");
  expect(status).not.toContain(tickets[1].body);
  expect(await say("/proposal 2")).toContain(tickets[1].body);
  expect(await say("/proposal spec")).toContain(spec.body);
  expect(saved).toContain("/implement");
  expect(saved).not.toMatch(/wayfinder|\["true"\]/);
  expect(status).toContain("wayfinder/");
  expect(status).toContain("from `" + p.base.slice(0, 10) + "`");
  expect(status).toContain('["true"]');
  const map = await say("/map");
  expect(map).toContain("/research terms");
  expect(map).not.toContain("subscription.js@" + p.base);
  const explanation = await say("Why does undo depend on cancellation?", choose);
  expect(explanation).toContain("Undo needs a scheduled cancellation to reverse.");
  expect(reviews).toHaveLength(2);
  expect(calls.slice(7)).toEqual(["interview"]);
  expect(await say("/status")).toBe(status);
  expect(await say("/map")).toBe(map);
  const change = await say("Could you split the undo ticket?");
  expect(change).toContain("Scope unchanged.");
  expect(change).toContain("Added “Reject undo at expiry”.");
  expect(change).toContain("Removed “Undo cancellation”.");
  expect(await say("/build " + old)).toContain("No action taken");
  expect(await say("/map")).toContain("Continue access through expiry.");
  expect(calls.slice(8)).toEqual(["interview", "slice"]);
  expect(p.git("branch", "--list")).toBe("* main");
});

test("agreeing to tests drafts tickets without granting build permission, even after reconnect", async () => {
  using p = project();
  const revised = [...testing, { seam: "Billing API", catches: "Renewal after cancellation", misses: "Button wording" }];
  const calls: string[] = [];
  const say = client(p, async job => {
    calls.push(job.slot);
    switch (job.slot) {
      case "interview":
        if (!job.plan) return { kind: "spec", text: "Plan cancellation." };
        expect(job.plan).toBe("testing");
        expect(job.conversation.some(m => m.text.includes(testing[0].misses))).toBe(true);
        if (job.conversation.at(-1)?.text === "Why?") return { kind: "explain", text: "We could check the billing API too." };
        expect(job.conversation.at(-2)?.text).toContain("billing API");
        return { kind: "spec", text: "Plan cancellation. Include the billing API in testing." };
      case "spec":
        return job.agreement.includes("billing API") ? { ...spec, testing: revised } : spec;
      case "slice":
        expect(job.spec.testing).toEqual(revised);
        expect(job.conversation.some(m => m.text === "Why?")).toBe(false);
        return { tickets };
      default: throw new Error("No build authorized");
    }
  });
  const dismissed = await say("Plan cancellation.", choices => {
    expect(choices).toEqual(["discuss", "confirm"]);
    return "discuss";
  });
  expect(dismissed).toContain("/status");
  expect(dismissed).not.toContain(testing[0].misses);
  const first = await say("/status");
  const id = (text: string) => commandName(text, "tests");
  expect(first).not.toContain("sha256:");
  expect(await say("/ids")).toMatch(/sha256:[a-f0-9]{64}/);
  expect(first).toContain(testing[0].misses);
  expect(first).not.toContain("/build ");
  expect(await say("/resume")).toBe(first);
  expect(await say("/build " + id(first))).toContain("No action taken");
  expect(await say("Why?", () => { throw new Error("Unexpected confirmation"); })).toContain("billing API");
  expect(await say("/status")).toBe(first);
  const edit = await say("Do that.");
  expect(edit).toContain("Button wording");
  expect(id(edit)).not.toBe(id(first));
  expect(await say("/tests " + id(first))).toContain("No action taken");
  expect(calls).toEqual(["interview", "spec", "interview", "interview", "spec"]);
  const proposal = await say("/tests " + id(edit));
  expect(proposal).toContain("1. **" + tickets[0].title);
  expect(proposal).toContain("/build ");
  expect(calls.slice(5)).toEqual(["slice"]);
  expect(p.git("branch", "--list")).toBe("* main");
});

test("a go-ahead reopens the saved revision and only the confirmation starts work", async () => {
  using p = project();
  const body = "Keep access through expiry.\n\n### Why\n\nThe month is already paid.";
  const question = "Does cancellation affect access immediately?";
  const answer = "No. Customers keep their paid month.";
  const calls: string[] = [];
  const say = client(p, async (job, _, _model, cwd) => {
    calls.push(job.slot);
    switch (job.slot) {
      case "interview":
        if (!job.plan) return { kind: "ticket", text: body, testing };
        expect(job.plan).toBe("planned");
        if (job.conversation.at(-1)?.text === "What happens if I go ahead?") {
          return { kind: "explain", text: "The change will be built locally." };
        }
        return { kind: "present", text: "Build the saved plan." };
      case "discuss": {
        const text = job.conversation.at(-1)!.text;
        if (text === "Why?") return { kind: "explain", text: "Access determines the last paid day." };
        if (text === "Build the plan I reviewed.") return { kind: "present", text: "Review the saved answer." };
        return { kind: "answer", text };
      }
      case "implement":
        expect(job.ticket.body).toBe(body);
        implement(cwd!, "A");
        return { kind: "candidate", text: "Cancelled." };
      case "specReview":
        if (!job.clarifications) return { summary: "Need a decision.", findings: [], question };
        expect(job.clarifications).toEqual([{ question, answer }]);
        return { summary: "Access kept.", findings: [], question: "" };
      case "standardsReview": return { summary: "OK", observations: [], findings: [] };
      default: throw new Error("Unexpected job");
    }
  });
  const saved = await say("Give me a plan only for now.", () => "plan");
  expect(saved).toContain("/implement");
  const id = commandName(await say("/status"), "build");
  expect(await say("What happens if I go ahead?", () => { throw new Error("Unexpected confirmation"); }))
    .toBe("The change will be built locally.");
  const shown = await say("Go ahead.", choices => {
    expect(choices).toEqual(["keep", "build"]);
    return "keep";
  });
  expect(shown).toContain("/implement");
  expect(shown).not.toContain(body);
  const stillSaved = await say("/status");
  expect(stillSaved).toContain(body);
  expect(commandName(stillSaved, "build")).toBe(id);
  expect(calls).toEqual(["interview", "interview", "interview"]);
  const paused = await say("Let's do it.", () => "build");
  expect(paused).toContain(question);
  expect(paused).toContain("Reply with your answer");
  expect(await say("/resume")).toContain(question);
  expect(await say("Why?")).toContain("Access determines");
  const tentative = await say("Withdraw access now.");
  const replaced = commandName(tentative, "build");
  const next = await say(answer);
  expect(next).toContain(answer);
  expect(next).not.toContain("Withdraw access now.");
  expect(await say("/build " + replaced)).toContain("No action taken");
  const revision = commandName(next, "build");
  expect(revision).not.toBe(id);
  expect(await say("/build " + id)).toContain("No action taken");
  expect(calls.filter(c => c === "specReview")).toHaveLength(1);
  await say("/plan " + revision);
  const resumed = await say("Build the plan I reviewed.");
  expect(resumed).toContain(answer);
  expect(resumed).toContain("/build " + revision);
  expect(await say("/build " + revision)).toContain("/reviews");
  expect(await say("/reviews")).toContain("Access kept.");
  expect(calls.filter(c => c === "implement")).toHaveLength(1);
  expect(calls.filter(c => c === "standardsReview")).toHaveLength(1);
  expect(calls.filter(c => c === "specReview")).toHaveLength(2);
  expect(p.git("rev-parse", "HEAD")).toBe(p.base);
});

test("planning, ticket merging and build permission leave the product document intact", async () => {
  using p = project();
  const merged = { ...tickets[0], title: "Cancellation and undo", body: tickets.map(t => t.body).join("\n\n") };
  const say = client(p, async (job, _, _model, cwd) => {
    switch (job.slot) {
      case "interview": return job.plan ? { kind: "reslice", text: "Merge into one." }
        : { kind: "spec", text: "Cancel renewal, keep paid access and allow undo until expiry." };
      case "spec": return spec;
      case "slice": return { tickets: job.previous ? [merged] : tickets };
      case "implement":
        expect(job.spec).toEqual(spec);
        expect(job.ticket).toEqual(merged);
        expect(job).not.toHaveProperty("conversation");
        implement(cwd!, "A");
        implement(cwd!, "B");
        return { kind: "candidate", text: "Both changes." };
      case "specReview":
        expect(job.spec).toEqual(spec);
        expect(job.tickets).toEqual([merged]);
        expect(job.approved.build).toBe(true);
        return { summary: "Both behaviors verified.", question: "", findings: [] };
      case "standardsReview": return { summary: "OK", observations: [], findings: [] };
      default: throw new Error("Unexpected job");
    }
  });
  const first = await say("Plan only. I want cancellation and undo as two tickets.", opts => opts.includes("confirm") ? "confirm" : "plan");
  expect(first).toContain("/implement");
  const old = commandName(await say("/status"), "build");
  const edit = await say("Merge them into one review, same behavior and tests.");
  expect(edit).toContain(spec.body);
  expect(edit).toContain("Scope unchanged.");
  const id = commandName(edit, "build");
  expect(await say("/build " + old)).toContain("No action taken");
  expect(await say("/build " + id)).toContain("/reviews");
  expect(await say("/reviews")).toContain("Both behaviors verified.");
});

test("a conversational go-ahead reopens the same test proposal before any tickets are drafted", async () => {
  using p = project();
  let drafts = 0;
  const say = client(p, async job => {
    if (job.slot === "interview") return { kind: job.plan ? "present" : "spec", text: spec.title };
    if (job.slot === "spec" && ++drafts === 1) return spec;
    throw new Error("No confirmation for " + job.slot);
  });
  const proposal = await say("Plan cancellation.");
  expect(proposal).toContain("/tests ");
  expect(await say("Show me the tests again.")).toBe(proposal);
  await say("Go ahead.", options => {
    expect(options).toEqual(["discuss", "confirm"]);
    return "discuss";
  });
  expect(drafts).toBe(1);
  expect(await say("/status")).toBe(proposal);
});
