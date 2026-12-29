import { expect, test } from "bun:test";
import { assignment, frontier, proposal, scope, testingSummary } from "./delivery.ts";

const testing = [{ seam: "Billing API", catches: "Renewal stops", misses: "Finding the cancel button" }];
const spec = { title: "Cancel a subscription", body: "Keep paid access.\n\n### Out of scope\n\nRefunds.", testing };
const cancel = { id: "cancel", title: "Cancel renewal", body: "The next charge is cancelled.", dependsOn: [] };
const undo = { id: "undo", title: "Undo cancellation", body: "Renewal resumes.", dependsOn: [cancel.id] };
const edit = { id: "edit", title: "Migrate billing", body: "Update all callers.", dependsOn: [], verification: "deferred" as const };
const finish = { ...edit, id: "finish", title: "Remove old API", dependsOn: [edit.id] };
const verify = { id: "verify", title: "Check migration", body: "Run all tests.", dependsOn: [edit.id, finish.id], verification: "integrate" as const };

test("workers finish ordinary work before deferred batches and never receive final verification", () => {
  const tickets = [edit, cancel, undo, finish, { ...verify, dependsOn: [...verify.dependsOn, undo.id] }];
  expect(frontier(tickets, [])).toEqual([cancel]);
  expect(frontier(tickets, [cancel])).toEqual([undo]);
  expect(frontier(tickets, [cancel, undo])).toEqual([edit]);
  expect(frontier(tickets, [cancel, undo, edit])).toEqual([finish]);
  expect(frontier(tickets, [cancel, undo, edit, finish])).toEqual([]);
});

test("proposal distinguishes deferred edits from host verification and flags mode-only revisions", () => {
  const { verification, ...ordinary } = edit;
  const next = [edit, finish, verify];
  const review = proposal(spec, next, { direct: false, previous: { spec, tickets: [ordinary] } });
  expect(review).toContain("Changed “Migrate billing” · Deferred checks");
  expect(review).toContain("Review waits for the full project check to pass on the combined commit");
  expect(review).toContain("**Migrate billing** · edit · Deferred checks · may land unverified");
  expect(review).toContain("**Check migration** · verify · Integrate and verify · host runs the full check without edits");
  const reverted = proposal(spec, [ordinary], { direct: false, previous: { spec, tickets: next } });
  expect(reverted).toContain("Changed “Migrate billing” · Checked individually");
  expect(reverted).not.toContain("Deferred checks");
});

test("review numbers tickets, names their blockers and invites changes before approval", () => {
  const tickets = [cancel, undo];
  const saved = scope(spec, tickets, false);
  expect(saved).toContain(spec.body);
  expect(saved).toContain("1. **Cancel renewal**");
  expect(saved).toContain(cancel.body);
  expect(saved).toContain("No blockers");
  expect(saved).toContain("2. **Undo cancellation**");
  expect(saved).toContain(undo.body);
  expect(saved).toContain("Blocked by ticket 1 (Cancel renewal)");
  const review = proposal(spec, tickets, { direct: false });
  expect(review).toContain(saved);
  expect(review).toContain("right size");
  expect(review).toContain("split or merge");
  expect(review).toContain("dependencies missing or unnecessary");
  expect(saved).not.toContain("split or merge");
});

test("a ticket edit keeps the Markdown inside its numbered item and preserves the agreement", () => {
  const revised = { ...cancel, body: "Cancel renewal.\n\n### Acceptance\n\n- Keep paid access.\n- Preserve `paidUntil`." };
  const review = proposal(spec, [revised, undo], { direct: false, previous: { spec, tickets: [cancel, undo] } });
  expect(review).toContain("Scope unchanged. Changed “Cancel renewal”.");
  expect(review).toContain("   Cancel renewal.\n\n   ### Acceptance\n\n   - Keep paid access.\n   - Preserve `paidUntil`.");
  expect(review).not.toContain("Changed “Undo cancellation”.");
});

test("direct assignments show the proposed test and its limits without a ticket quiz", () => {
  for (const route of ["small", "ticket"] as const) {
    const direct = assignment(route, cancel.body, testing);
    const review = proposal(direct.spec, direct.tickets, { direct: true });
    expect(review.split(cancel.body)).toHaveLength(2);
    for (const part of Object.values(testing[0])) expect(review).toContain(part);
    expect(review).toContain("what you want checked?");
    expect(review).not.toContain("Proposed tickets");
    expect(review).not.toContain("right size");
  }
});

test("a change in testing is visible even when scope and ticket prose stay the same", () => {
  const revised = { ...spec, testing: [...testing, { seam: "Settings page", catches: "Cancel is visible", misses: "Mobile" }] };
  const previous = { spec, tickets: [cancel] };
  const review = proposal(revised, [cancel], { direct: false, previous });
  expect(review).toContain("Scope unchanged. Testing revised.");
  expect(review).toContain(testingSummary(revised));
  expect(review).toContain("Settings page");
  expect(review).not.toContain("merge");
  expect(proposal(spec, [cancel, undo], { direct: false, previous })).not.toContain("Testing revised.");
});
