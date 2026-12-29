import { expect, test } from "bun:test";
import { buildDiscussionContext, buildStatus } from "../application/build-status.ts";
import type { State, Ticket, Worker } from "../application/ports.ts";

const ticket = (id: string, title: string): Ticket => ({ id, title, body: "", dependsOn: [] });
const state: State = {
  phase: "working", conversation: [], message: "Stale checkpoint message",
  tickets: [ticket("a", "Accounts"), ticket("b", "Billing"), ticket("c", "Cancellation")],
  integrated: [{ id: "a", commit: "commit-a" }],
  prepared: [{ id: "b", candidate: "commit-b", parent: "base" }],
};

test("a status question shows both running workers without claiming a prepared ticket landed", () => {
  const workers = new Set<Worker>([
    { slot: "implement", ticketId: "b", title: "Billing", correction: false, parent: "commit-a", recovery: "merge" },
    { slot: "implement", ticketId: "c", title: "Cancellation", correction: false, parent: "commit-a" },
  ]);
  expect(buildStatus(state, workers)).toBe(
    "Build running. 1 of 3 tickets integrated. Merging “Billing”. Working on “Cancellation”. No decision needed right now.");
  expect(buildStatus(state, [], ["combine"])).toContain("Integrating “Billing”.");
  const intent = { id: "c", candidate: "commit-c", parent: "commit-a" };
  expect(buildStatus({ ...state, intent }, [], ["integrate"])).toContain("Integrating “Cancellation”.");
});

test("repairs and final verification do not inflate the edit count or carry over an earlier check", () => {
  const tickets: Ticket[] = [
    { ...ticket("a", "Rename"), verification: "deferred" },
    { ...ticket("b", "Update callers"), verification: "deferred" },
    { ...ticket("verify", "Verify together"), verification: "integrate", dependsOn: ["a", "b"] },
  ];
  const integrated = [...state.integrated, { id: "b", commit: "commit-b" }, { id: "check-commit-b", commit: "fix" }];
  const live = { ...state, tickets, integrated, prepared: [], checks: "Stale check output" };
  expect(buildStatus(live, [], ["check"])).toBe(
    "Build running. 2 of 2 edit tickets integrated. 2 landed with checks deferred. Running the full project check. No decision needed right now.");
});

test("review activity and a real decision are visible without echoing private report text", () => {
  const summary = buildStatus(state, [{ slot: "specReview", head: "candidate" }, { slot: "standardsReview", head: "candidate" }]);
  expect(summary).toContain("Reviewing against the spec. Checking project standards.");
  const decision = { question: "When should access end?" };
  const waiting = buildStatus({ ...state, phase: "decision", decision });
  expect(waiting).toContain(decision.question);
  expect(waiting).not.toContain("No decision needed");
});

test("live discussion distinguishes current work, awaiting integration and outstanding dependencies", () => {
  const snapshot: State = {
    ...state,
    tickets: [...state.tickets!, { ...ticket("d", "Undo"), dependsOn: ["a", "b", "c"] },
      ticket("e", "Receipt"), ticket("f", "Refund")],
    intent: { id: "f", candidate: "commit-f", parent: "base" },
  };
  const workers = new Set<Worker>([
    { slot: "implement", ticketId: "c", title: "Cancellation", correction: false, parent: "base" },
  ]);
  const before = structuredClone(snapshot);
  const context = buildDiscussionContext(snapshot, workers.values(), ["integrate"]);
  expect(context).toContain("1 of 6 tickets integrated");
  expect(context).toContain("Working on “Cancellation”");
  expect(context).toContain("Integrating “Refund”");
  expect(context).toContain("Latest integrated · “Accounts”");
  expect(context).toContain("Prepared, pending integration · “Billing”, “Refund”");
  expect(context).toContain("Ready (1) · “Receipt”");
  expect(context).toContain("“Undo” waits for “Billing”, “Cancellation” to land.");
  expect(context).toContain("requires a full check");
  expect(snapshot).toEqual(before);
});

test("live discussion omits stale decisions and private evidence even while a check is running", () => {
  const question = "When should access end?";
  const snapshot: State = {
    ...state, spec: { title: "Subscription changes", body: "private specification", testing: [] },
    checks: "private prior pass", diagnostics: "private log", decision: { question },
    approved: { build: true, revision: "private revision" },
    conversation: [{ role: "assistant", text: "private turn" }],
  };
  const checking = buildDiscussionContext(snapshot, [], ["check"]);
  expect(checking).toContain("Subscription changes");
  expect(checking).toContain("Running the full project check.");
  expect(checking).not.toContain(question);
  expect(checking).not.toMatch(/private|Stale|commit-/);
  expect(buildDiscussionContext({ ...snapshot, phase: "decision" })).toContain(question);
});

test("a long plan, large dependency list and long question still produce a bounded snapshot", () => {
  const tickets = Array.from({ length: 250 }, (_, i) =>
    ({ ...ticket(String(i), "x".repeat(200)), body: "private body" }));
  const dependencies = tickets.map(t => t.id);
  const waiting = Array.from({ length: 50 }, (_, i) =>
    ({ ...ticket("blocked-" + i, "y".repeat(200)), dependsOn: dependencies }));
  const context = buildDiscussionContext({ ...state, tickets: [...tickets, ...waiting], integrated: [], prepared: [],
    phase: "decision", decision: { question: "A question " + "?".repeat(10_000) } });
  expect(context).toContain("A question");
  expect(context).toContain("248 more");
  expect(context).not.toContain("private body");
  expect(context.length).toBeLessThan(3200);
});
