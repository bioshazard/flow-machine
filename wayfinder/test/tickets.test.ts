import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { checkpoint, sqliteTickets } from "../adapters/sqlite.ts";
import type { ObserveStep, State, TicketStore } from "../application/ports.ts";
import { saveCheckpoint } from "../application/tickets.ts";
import { accept, type Planning, type Proposal } from "../domain/planning.ts";
import { open } from "../compose.ts";
import { release } from "../release.ts";
import { implement, project, spec, tickets } from "./subscriptions.ts";

const plan: State = {
  phase: "planned", route: "spec", conversation: [], message: "", integrated: [], tickets, spec, base: "base",
  revision: "first", approved: { revision: "first", build: false },
};
const map: Planning = {
  destination: "Cancellation", notes: "", fog: [], decisions: [], conversation: [], revision: 1, serial: 0,
  questions: [
    { id: "A", title: "Paid access", question: "When does access end?", kind: "grilling", blockedBy: [] },
    { id: "B", title: "Undo", question: "When can customers undo?", kind: "grilling", blockedBy: ["A"] },
  ],
};

test("a draft never settles a question or replaces the saved breakdown", () => {
  using db = new Database(":memory:");
  const store = sqliteTickets(db, "first");
  const other = sqliteTickets(db, "second");
  const proposal: Proposal = { type: "decision", followUp: [], decision: {
    id: "A", title: "Paid access", kind: "answer", text: "End of period.", citations: [],
  } };
  const pending: Planning = { ...map, pending: { id: "review", proposal } };
  saveCheckpoint({ tickets: store, save() {} }, { ...plan, map: pending });
  expect(store.read("decision", "A")?.status).toBe("open");
  expect(store.read("decision", "B")?.dependsOn).toEqual(["A"]);
  expect(other.list()).toEqual([]);
  const accepted = accept(pending, proposal);
  const draft: State = { ...plan, map: accepted, phase: "approval", approved: undefined, revision: "next",
    tickets: [{ ...tickets[0], body: "Include undo." }] };
  saveCheckpoint({ tickets: store, save() {} }, draft);
  expect(store.read("decision", "A")).toMatchObject({ status: "resolved", answer: "End of period." });
  expect(store.read("delivery", "A")?.body).toBe(tickets[0].body);
  expect(store.read("delivery", "B")?.dependsOn).toEqual(["A"]);
  saveCheckpoint({ tickets: store, save() {} }, { ...draft, approved: { revision: "next", build: true } }, draft);
  expect(store.read("delivery", "A")?.body).toBe("Include undo.");
  expect(store.read("delivery", "B")).toBeUndefined();
  expect(store.read("decision", "B")?.status).toBe("open");
});

const host = release("local", () => []);

test("publication reports a rollback and a later successful commit, without exposing ordinary saves", () => {
  using db = new Database(":memory:");
  const store = sqliteTickets(db, "decisions");
  const events: string[] = [];
  const onStep: ObserveStep = step => {
    events.push(step);
    return status => events.push(status + " " + store.list().length);
  };
  const draft: State = { phase: "mapping", conversation: [], message: "", integrated: [] };
  const saved = { ...draft, map };
  const ports = { tickets: store, onStep, save() {} };
  saveCheckpoint(ports, draft);
  expect(events).toEqual([]);
  expect(() => saveCheckpoint({ ...ports, save() { throw new Error("rollback"); } }, saved, draft)).toThrow("rollback");
  saveCheckpoint(ports, saved, draft);
  saveCheckpoint(ports, saved, saved);
  expect(events).toEqual(["saveMap", "failed 0", "saveMap", "completed 2"]);
});

test("a cited answer commits with its checkpoint without announcing another map save", () => {
  using db = new Database(":memory:");
  const store = sqliteTickets(db, "research");
  const events: string[] = [];
  const onStep: ObserveStep = step => {
    events.push(step);
    return status => events.push(status);
  };
  const ports = { tickets: store, onStep, save() {} };
  const saved: State = { phase: "mapping", conversation: [], message: "", integrated: [],
    map: { ...map, questions: [{ ...map.questions[0], kind: "research" }, map.questions[1]] } };
  saveCheckpoint(ports, saved);
  const answered = { ...saved, map: { ...saved.map!, decisions: [{
    id: "A", title: "Paid access", kind: "answer" as const, text: "Until expiry.", citations: ["terms.md"], researchRef: "note",
  }] } };
  expect(() => saveCheckpoint({ ...ports, save() { throw new Error("rollback"); } }, answered, saved)).toThrow("rollback");
  expect(store.read("decision", "A")?.status).toBe("open");
  saveCheckpoint(ports, answered, saved);
  expect(store.read("decision", "A")).toMatchObject({ status: "resolved", researchRef: "note" });
  const decision: Proposal = { type: "decision", followUp: [], decision: {
    id: "B", title: "Undo", kind: "answer", text: "Before expiry.", citations: [],
  } };
  saveCheckpoint(ports, { ...answered, map: accept(answered.map, decision) }, answered);
  expect(events).toEqual(["saveMap", "completed", "saveMap", "completed"]);
});

function effort(dir: string, store?: TicketStore) {
  const sizes = { large: "large", medium: "medium", small: "small" };
  const app = checkpoint(dir, "cancel", host, "workflow", sizes, ["true"])!;
  const ports = { tickets: store ?? app.tickets, save: app.save };
  return { ...app, save: (s: State) => saveCheckpoint(ports, s, app.read()) };
}

test("test agreement publishes a durable spec even if slicing has not finished", () => {
  using p = project();
  const app = effort(p.dir);
  const testing: State = { phase: "testing", conversation: [], message: "", integrated: [], spec, base: "base" };
  app.save(testing);
  expect(app.tickets.readSpec()).toBeUndefined();
  app.save({ ...testing, phase: "slicing" });
  app.close();
  const reopened = effort(p.dir);
  try {
    expect(reopened.tickets.readSpec()).toEqual(spec);
    expect(reopened.tickets.list()).toEqual([]);
  } finally { reopened.close(); }
});

test("a reference follows only the saved breakdown and its own spec within the project", () => {
  using db = new Database(":memory:");
  using other = new Database(":memory:");
  const source = sqliteTickets(db, "source");
  const reader = sqliteTickets(db, "reader");
  const save = (s: State, previous?: State) => saveCheckpoint({ tickets: source, save() {} }, s, previous);
  save(plan);
  const a = source.reference("first", tickets[0]);
  const assignment = { ticket: tickets[0], spec, base: "base", revision: "first" };
  expect(reader.readAssignment(a)).toEqual(assignment);
  expect(reader.readAssignment(source.reference("first", tickets[1]))).toBeUndefined();
  expect(reader.readAssignment("unknown")).toBeUndefined();
  expect(sqliteTickets(other, "source").readAssignment(a)).toBeUndefined();
  expect(reader.list()).toEqual([]);
  const original = source.read("delivery", "A")!;
  source.update({ ...original, body: "Edited outside approval." });
  expect(reader.readAssignment(a)).toBeUndefined();
  source.update(original);

  const changed = { ...spec, body: "New scope." };
  const pending: State = { ...plan, spec: changed, phase: "testing", revision: undefined, approved: undefined };
  save({ ...pending, phase: "slicing" }, pending);
  expect(source.readSpec()).toEqual(changed);
  expect(reader.readAssignment(a)).toEqual(assignment);
  const revised: State = { ...plan, spec: changed, revision: "next", approved: { revision: "next", build: false } };
  save(revised, pending);
  expect(reader.readAssignment(a)).toBeUndefined();
  const next = source.reference("next", tickets[0]);
  expect(reader.readAssignment(next)).toEqual({ ...assignment, revision: "next", spec: changed });
  const resliced: State = { ...revised, tickets: [tickets[0]], revision: "split", approved: { revision: "split", build: false } };
  save(resliced, revised);
  expect(reader.readAssignment(next)).toBeUndefined();
  const split = source.reference("split", tickets[0]);
  expect(reader.readAssignment(split)).toEqual({ ...assignment, revision: "split", spec: changed });
  save({ ...resliced, phase: "working", approved: { revision: "split", build: true } }, resliced);
  expect(reader.readAssignment(split)).toBeUndefined();
});

test("saving a recovered build cannot release an independent ticket without its integrated work and clarifications", () => {
  using db = new Database(":memory:");
  const source = sqliteTickets(db, "source");
  const reader = sqliteTickets(db, "reader");
  const independent = { ...tickets[1], dependsOn: [] };
  saveCheckpoint({ tickets: source, save() {} }, {
    ...plan, route: "wayfinder", recoveredHead: "first-edit", head: "first-edit",
    tickets: [tickets[0], independent], integrated: [{ id: "A", commit: "first-edit" }],
    clarifications: [{ question: "Until when?", answer: "Until midnight UTC." }],
  });
  expect(source.read("delivery", "A")?.status).toBe("integrated");
  expect(source.read("delivery", "B")?.status).toBe("open");
  expect(reader.readAssignment(source.reference("first", independent))).toBeUndefined();
});

test("handoff carries settled answers and agreed terms without planning history or draft changes", () => {
  using db = new Database(":memory:");
  const source = sqliteTickets(db, "source");
  const reader = sqliteTickets(db, "reader");
  const term = { kind: "term" as const, context: "", title: "Paid access", body: "Access through expiry." };
  const answer = { id: "A", title: "Paid access", kind: "answer" as const, text: "At expiry.", citations: ["terms.md"] };
  const pending: Proposal = { type: "decision", followUp: [], decision: {
    id: "B", title: "Undo", kind: "answer", text: "Tentative answer", citations: [],
  } };
  const state: State = {
    ...plan, route: "wayfinder", notes: [{ ...term, body: "Earlier wording." }],
    map: { ...map, decisions: [{ ...answer, notes: [term] }], active: "B", pending: { id: "preview", proposal: pending },
      conversation: [{ role: "user", text: "Private discussion." }] },
  };
  saveCheckpoint({ tickets: source, save() {} }, state);
  const reference = source.reference("first", tickets[0]);
  const decision = source.read("decision", "A")!;
  source.update({ ...decision, body: "Later tracker edit." });
  expect(reader.readAssignment(reference)).toEqual({
    spec, ticket: tickets[0], base: "base", revision: "first",
    context: { notes: [term], decisions: [{ ...answer, question: "When does access end?", blockedBy: [] }] },
  });
});

test("a prototype-backed plan keeps assignments within the effort holding the checkout", () => {
  using db = new Database(":memory:");
  const source = sqliteTickets(db, "source");
  saveCheckpoint({ tickets: source, save() {} }, { ...plan, evidence: [
    { kind: "ui", brief: "Undo button", artifact: "private", commit: "demo", report: "Variants", verdict: "Keep B." },
  ] });
  expect(source.read("delivery", "A")?.status).toBe("open");
  expect(sqliteTickets(db, "reader").readAssignment(source.reference("first", tickets[0]))).toBeUndefined();
});

test("a small change or borrowed assignment never advertises work to another effort", () => {
  using db = new Database(":memory:");
  for (const route of ["small", "ticket"] as const) {
    const store = sqliteTickets(db, route);
    saveCheckpoint({ tickets: store, save() {} }, { ...plan, route, tickets: [tickets[0]] });
    expect(store.readAssignment(store.reference("first", tickets[0]))).toBeUndefined();
  }
});

test("integration stays distinct from successful delivery when review is blocked", () => {
  using db = new Database(":memory:");
  const store = sqliteTickets(db, "source");
  const ports = { tickets: store, save() {} };
  const blocked: State = { ...plan, phase: "blocked", integrated: tickets.map(t => ({ id: t.id, commit: t.id })),
    approved: { revision: "first", build: true }, unresolved: ["Missing coverage"] };
  saveCheckpoint(ports, blocked);
  expect(store.list().map(t => t.status)).toEqual(["integrated", "integrated"]);
  saveCheckpoint(ports, { ...blocked, phase: "delivered", unresolved: undefined }, blocked);
  expect(store.list().map(t => t.status)).toEqual(["resolved", "resolved"]);
});

test("SQLite saves tickets and checkpoint together and leaves unrelated tracker edits intact", () => {
  using p = project();
  const app = effort(p.dir);
  using db = new Database(join(p.dir, "efforts.sqlite"));
  db.exec(`CREATE TRIGGER fail BEFORE INSERT ON ticket WHEN NEW.id='B'
    BEGIN SELECT RAISE(ABORT, 'ticket write failed'); END`);
  expect(() => app.save(plan)).toThrow("ticket write failed");
  expect(app.read().phase).toBe("new");
  expect(app.tickets.list()).toEqual([]);
  db.exec("DROP TRIGGER fail");
  app.save(plan);
  app.close();
  const reopened = effort(p.dir);
  const second = reopened.tickets.read("delivery", "B")!;
  reopened.tickets.update({ ...second, body: "Edited separately." });
  reopened.save({ ...plan, phase: "working", approved: { revision: "first", build: true },
    integrated: [{ id: "A", commit: "checked" }] });
  expect(reopened.tickets.read("delivery", "A")).toMatchObject({ status: "integrated", commit: "checked" });
  expect(reopened.tickets.read("delivery", "B")?.body).toBe("Edited separately.");
  reopened.close();
});

test("a failing injected tracker rolls back its batch and prevents checkpoint advancement", () => {
  using p = project();
  using db = new Database(":memory:");
  const tracker = sqliteTickets(db, "external");
  const app = effort(p.dir, { ...tracker, create(ticket) {
    if (ticket.id === "B") throw new Error("tracker unavailable");
    tracker.create(ticket);
  } });
  expect(() => app.save(plan)).toThrow("tracker unavailable");
  expect(tracker.list()).toEqual([]);
  expect(app.read().phase).toBe("new");
  app.close();
});

test("an edited tracker ticket blocks dispatch until its approved contents are restored", async () => {
  using p = project();
  using db = new Database(":memory:");
  const tracker = sqliteTickets(db, "external");
  const workers: string[] = [];
  const app = open({
    repo: p.repo, dir: p.dir, id: "cancel", model: "scripted", check: [process.execPath, "check.js"], tickets: tracker,
    onWorker(worker) {
      if (worker.slot === "implement") workers.push(worker.ticketId);
      return () => {};
    },
    async executor(job, _instructions, _model, cwd) {
      switch (job.slot) {
        case "interview": return { kind: "spec", text: "Keep paid access." };
        case "spec": return spec;
        case "slice": return { tickets };
        case "implement":
          implement(cwd!, job.ticket.id);
          return { kind: "candidate", text: job.ticket.title };
        case "specReview": return { findings: [], question: "", summary: "Checked cancellation and undo." };
        case "standardsReview": return { findings: [], observations: [], summary: "No conflicts." };
      }
    },
  });
  try {
    const proposed = await app.turn({ type: "say", text: "Customers can cancel and undo." });
    const draft = await app.turn({ type: "confirmTesting", id: proposed.testingId! });
    expect(tracker.list()).toEqual([]);
    const revision = draft.revision!;
    await app.turn({ type: "approve", revision, build: false });
    const approved = tracker.read("delivery", "A")!;
    tracker.update({ ...approved, body: "End access immediately." });
    const blocked = await app.turn({ type: "approve", revision, build: true });
    expect(blocked).toMatchObject({ phase: "blocked", message: expect.stringContaining("no longer matches") });
    expect(workers).toEqual([]);
    tracker.update({ ...approved, verification: "deferred" });
    expect(await app.turn({ type: "resume" })).toMatchObject({ phase: "blocked", message: expect.stringContaining("no longer matches") });
    expect(workers).toEqual([]);
    tracker.update(approved);
    const result = await app.turn({ type: "resume" });
    expect(result.phase).toBe("delivered");
    expect(workers).toEqual(["A", "B"]);
    for (const { id, commit } of result.integrated) {
      expect(tracker.read("delivery", id)).toMatchObject({ status: "resolved", commit });
    }
  } finally { app.close(); }
}, 20_000);
