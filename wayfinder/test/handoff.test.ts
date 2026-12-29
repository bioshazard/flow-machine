import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { sqliteTickets } from "../adapters/sqlite.ts";
import { TicketUnavailable } from "../application/handoff.ts";
import type { Effort, Job } from "../application/ports.ts";
import { saveCheckpoint } from "../application/tickets.ts";
import { open } from "../compose.ts";
import { implement, project, spec, tickets } from "./subscriptions.ts";

function setup() {
  const p = project();
  const jobs: Job[] = [];
  const efforts: Effort[] = [];
  function start(id: string) {
    const effort = open({
      ...p, id, model: "scripted", check: [process.execPath, "check.js"],
      async executor(job, _, _model, cwd) {
        jobs.push(job);
        switch (job.slot) {
          case "interview":
            if (job.conversation.at(-1)?.text === "Why?") return { kind: "explain", text: "To preserve paid access." };
            if (job.conversation.at(-1)?.text === "Change scope.") {
              return { kind: "small", text: "Local change only.", testing: spec.testing };
            }
            return { kind: "spec", text: spec.title };
          case "spec": return spec;
          case "slice": return { tickets };
          case "implement":
            implement(cwd!, job.ticket.id);
            return { kind: "candidate", text: "Ready." };
          case "specReview": return { findings: [], question: "", summary: "Cancellation works." };
          case "standardsReview": return { findings: [], observations: [], summary: "No conflicts." };
        }
      },
    });
    efforts.push(effort);
    return effort;
  }
  async function savePlan() {
    const source = start("source");
    const testing = await source.turn({ type: "say", text: "Private planning conversation." });
    const proposal = await source.turn({ type: "confirmTesting", id: testing.testingId! });
    const revision = proposal.revision!;
    await source.turn({ type: "approve", revision, build: false });
    const references = source.tickets.list().flatMap(t => t.kind === "delivery" ? [t.reference] : []);
    jobs.length = 0;
    return { source, revision, references };
  }
  return { ...p, start, savePlan, jobs, [Symbol.dispose]() {
    for (const effort of efforts) effort.close();
    p[Symbol.dispose]();
  } };
}

test("a fresh effort retrieves just the referenced ticket and parent spec and requires its own build approval", async () => {
  using f = setup();
  const { source, references: [reference], revision } = await f.savePlan();
  const receiver = f.start("receiver");
  const draft = await receiver.turn({ type: "ticket", reference });
  expect(draft).toMatchObject({ phase: "approval", route: "ticket", source: { reference, revision }, spec, tickets: [tickets[0]] });
  expect(draft.approved).toBeUndefined();
  for (const text of [reference, tickets[0].title, tickets[0].body, spec.title, spec.body, spec.testing[0].seam]) {
    expect(draft.message).toContain(text);
  }
  expect(draft.message).not.toContain(tickets[1].title);
  expect(draft.revision).not.toBe(revision);
  await expect(receiver.turn({ type: "approve", revision, build: true })).rejects.toThrow("Stale approval");
  await receiver.turn({ type: "approve", revision: draft.revision!, build: false });
  receiver.close();
  expect(f.jobs).toEqual([]);
  const reopened = f.start("receiver");
  const result = await reopened.turn({ type: "approve", revision: draft.revision!, build: true });
  expect(result.phase).toBe("delivered");
  expect(f.jobs[0]).toMatchObject({ slot: "implement", ticket: tickets[0], spec, approved: { revision: draft.revision } });
  expect(f.jobs.filter(j => j.slot === "implement")).toHaveLength(1);
  expect(JSON.stringify(f.jobs)).not.toContain("Private planning conversation.");
  const review = f.jobs.find(job => job.slot === "specReview")!;
  expect(review.tickets).toEqual([tickets[0]]);
  expect(review.standaloneTicket).toBe(true);
  expect(review.spec).toEqual(spec);
  expect(source.state().phase).toBe("planned");
  expect(source.tickets.read("delivery", "A")?.status).toBe("open");
  expect(reopened.tickets.read("delivery", "A")?.status).toBe("resolved");
});

test("unavailable references cannot start work or replace an effort, even if the source changed after lookup", async () => {
  using f = setup();
  const { source, references: [reference, blocked], revision } = await f.savePlan();
  const receiver = f.start("receiver");
  for (const ref of [blocked, "unknown"]) {
    await expect(receiver.turn({ type: "ticket", reference: ref })).rejects.toThrow(TicketUnavailable);
    expect(receiver.state().phase).toBe("new");
  }
  const draft = await receiver.turn({ type: "ticket", reference });
  await expect(receiver.turn({ type: "ticket", reference })).rejects.toThrow("new effort");
  expect(f.jobs).toEqual([]);
  await source.turn({ type: "approve", revision, build: true });
  f.jobs.length = 0;
  await expect(receiver.turn({ type: "approve", revision: draft.revision!, build: true })).rejects.toThrow(TicketUnavailable);
  expect(receiver.state().approved).toBeUndefined();
  expect(f.jobs).toEqual([]);
});

test("a question retains the handoff, a local scope change detaches it and a changed base invalidates it", async () => {
  using f = setup();
  const { source, references: [reference] } = await f.savePlan();
  const receiver = f.start("receiver");
  const draft = await receiver.turn({ type: "ticket", reference });
  const question = await receiver.turn({ type: "say", text: "Why?" });
  expect(question.source).toEqual(draft.source);
  expect(question.revision).toBe(draft.revision);
  const resumed = await receiver.turn({ type: "resume" });
  expect(resumed.message).toBe(draft.message);
  expect(resumed.approved).toBeUndefined();
  f.git("commit", "--allow-empty", "-m", "New project base");
  await expect(receiver.turn({ type: "approve", revision: draft.revision!, build: true })).rejects.toThrow(TicketUnavailable);
  const updated = await receiver.turn({ type: "say", text: "Change scope." });
  expect(updated.source).toBeUndefined();
  expect(updated.spec?.body).toBe("Local change only.");
  expect(updated.revision).not.toBe(draft.revision);
  expect(source.tickets.read("delivery", "A")?.body).toBe(tickets[0].body);
  expect(f.jobs.map(job => job.slot)).toEqual(["interview", "interview"]);
});

test("source notes and settled decisions inform the ticket and its correction without granting document edits", async () => {
  using p = project();
  using db = new Database(":memory:");
  const source = sqliteTickets(db, "plan");
  const note = { kind: "term" as const, title: "Paid access", body: "Access through the paid period.", context: "" };
  const question = { id: "trial", title: "Trials", question: "Include trials?", blockedBy: [], kind: "grilling" as const };
  const decision = { id: question.id, title: question.title, text: "Paid accounts only.", kind: "exclude" as const, citations: ["terms.md"] };
  saveCheckpoint({ tickets: source, save() {} }, {
    phase: "planned", route: "wayfinder", message: "", integrated: [], conversation: [], base: p.base, spec, tickets,
    revision: "saved", approved: { revision: "saved", build: false }, notes: [note],
    map: { revision: 1, serial: 1, notes: "", destination: "Cancellation", fog: [], questions: [question],
      decisions: [decision], conversation: [{ role: "user", text: "Private planning discussion" }] },
  });
  const seen: string[] = [];
  const receiver = open({
    ...p, id: "receiver", tickets: sqliteTickets(db, "receiver"), model: "scripted", check: [process.execPath, "check.js"],
    async executor(job, _, _model, cwd, _signal, _meter, policy) {
      if (job.slot === "standardsReview") return { findings: [], observations: [], summary: "No conflicts." };
      if (job.slot !== "implement" && job.slot !== "specReview") throw new Error("Unexpected " + job.slot);
      seen.push(job.slot);
      expect(job.approvedNotes).toEqual([note]);
      expect(job.decisions?.[0].exclusion).toContain(decision.text);
      expect(await policy?.readDecision?.("trial")).toMatchObject({ ...decision, question: question.question });
      expect(JSON.stringify(job)).not.toContain("Private planning discussion");
      if (job.slot === "specReview") {
        expect(job.references).toEqual([{ title: decision.title, citations: decision.citations }]);
        expect(job.standaloneTicket).toBe(true);
        const findings = job.verifiedCommits.length === 1
          ? [{ requirementQuote: tickets[0].body, detail: "Document the paid-period boundary." }] : [];
        return { findings, question: "", summary: "Checked the boundary." };
      }
      expect(JSON.stringify(job)).not.toContain("terms.md");
      if (job.correction) {
        expect(job.spec.body).toContain(tickets[0].title);
        expect(job.spec.body).toContain(tickets[0].body);
        expect(job.spec.body).not.toContain(tickets[1].title);
        appendFileSync(join(cwd!, "subscription.js"), "// Access ends when the paid period ends.\n");
      } else implement(cwd!, "A");
      return { kind: "candidate", text: "Done." };
    },
  });
  try {
    const draft = await receiver.turn({ type: "ticket", reference: source.reference("saved", tickets[0]) });
    expect(draft.message).toContain(note.body);
    expect(draft.message).toContain(decision.text);
    expect(draft.message).not.toContain("Private planning discussion");
    const result = await receiver.turn({ type: "approve", revision: draft.revision!, build: true });
    expect(result.phase).toBe("delivered");
    expect(result.documentation).toBeUndefined();
    expect(p.git("diff", "--name-only", p.base, receiver.branch)).toBe("subscription.js");
    expect(seen).toEqual(["implement", "specReview", "implement", "specReview"]);
  } finally { receiver.close(); }
});
