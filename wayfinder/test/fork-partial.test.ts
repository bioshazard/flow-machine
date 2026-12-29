import { expect, test } from "bun:test";
import { digest } from "../../lib/runshape/core/index.ts";
import { forkPlan } from "../application/fork-plan.ts";
import { proposePlan } from "../application/machine.ts";
import { mapAgreement } from "../application/mapping.ts";
import type { State } from "../application/ports.ts";
import { spec, tickets } from "./subscriptions.ts";

const ports = { revision: digest, check: ["test"] };

function blocked(): State {
  const map: NonNullable<State["map"]> = {
    destination: "Allow cancellation.", notes: "", revision: 2, serial: 2, conversation: [], fog: [],
    questions: [{ id: "undo", kind: "grilling", title: "Undo", question: "Until when?", blockedBy: [] }],
    decisions: [{ id: "undo", title: "Undo", kind: "answer", text: "Until expiry.", citations: [] }],
  };
  return {
    phase: "blocked", route: "wayfinder", base: "base", map, agreement: mapAgreement(map), spec,
    tickets: [...tickets, { id: "C", title: "Expiry", body: "Show the expiry date.", dependsOn: [] }],
    notes: [{ kind: "term", context: "", title: "Expiry", body: "End of the paid period." }],
    documentation: "docs", head: "combined", revision: "old", approved: { revision: "old", build: true },
    integrated: [{ id: "A", commit: "first" }, { id: "C", commit: "combined", worker: { base: "docs", commit: "other" } }],
    clarifications: [{ question: "Use which time zone?", answer: "UTC." }],
    sourceFindings: [{ kind: "found", text: "Access ends at midnight.", unresolved: [] }],
    conversation: [{ role: "user", text: "Cancel renewal." }, { role: "assistant", text: "Failure details" }],
    message: "Blocked.", diagnostics: "Raw output",
  };
}

test("partial Wayfinder recovery preserves landed work and settled answers without build authority", () => {
  const source = blocked();
  const copy = forkPlan(source, "base", ports);
  expect(copy).toEqual({
    phase: "approval", route: "wayfinder", base: "base", map: source.map, agreement: source.agreement,
    spec, tickets: source.tickets, notes: source.notes, sourceFindings: source.sourceFindings,
    documentation: "docs", head: "combined", recoveredHead: "combined", integrated: source.integrated,
    clarifications: source.clarifications, message: expect.stringContaining("UTC."), revision: expect.any(String),
    conversation: [source.conversation[0], { role: "assistant", text: copy.message }],
  });
  expect(copy.revision).not.toBe(source.revision);
  expect(forkPlan({ ...source, recoveredHead: "first" }, "base", ports)).toEqual(copy);
  copy.integrated[1].worker!.commit = "changed";
  copy.clarifications![0].answer = "Local.";
  expect(source).toEqual(blocked());
});

test("approval covers the imported commits, worker evidence, answers and commands, and survives later integrations", () => {
  const source = blocked();
  const copy = forkPlan(source, "base", ports);
  for (const change of [
    (s: State) => { s.integrated[0].commit = "other-first"; },
    (s: State) => { s.integrated[1].worker!.commit = "other-worker"; },
    (s: State) => { s.integrated[1].commit = s.head = "other-head"; },
    (s: State) => { s.documentation = s.integrated[1].worker!.base = "base"; },
    (s: State) => { s.clarifications![0].answer = "Local."; },
  ]) {
    const changed = blocked();
    change(changed);
    expect(forkPlan(changed, "base", ports).revision).not.toBe(copy.revision);
  }
  expect(forkPlan(source, "base", { ...ports, prepare: ["install"] }).revision).not.toBe(copy.revision);
  const continued = { ...copy, head: "last", integrated: [...copy.integrated, { id: "B", commit: "last" }] };
  expect(proposePlan(ports, continued).revision).not.toBe(copy.revision);
  const approved = { revision: copy.revision!, build: true };
  expect(proposePlan(ports, { ...continued, approved, phase: "working" }).revision).toBe(copy.revision);
});

test("partial recovery rejects ambiguous commits, impossible worker starts and unfinished work", () => {
  const source = blocked();
  const [first, combined] = source.integrated;
  const candidate = { id: "B", parent: "combined", candidate: "edit" };
  const invalid: Partial<State>[] = [
    { phase: "working" }, { revision: "changed" }, { decision: { question: "Which zone?" } },
    { clarifications: [{ question: "Which zone?", answer: " " }] }, { checks: "Passed." },
    { fix: tickets[1] }, { intent: candidate }, { prepared: [candidate] },
    { head: "other" }, { recoveredHead: "docs" }, { documentation: undefined }, { notes: [] },
    { integrated: [{ ...first, id: "missing" }, combined] },
    { integrated: [{ ...first, id: "B" }, combined] },
    { integrated: [first, { ...combined, id: "A" }] },
    { integrated: [first, { ...combined, id: "B" }] },
    { integrated: [{ ...first, commit: "other" }, combined] },
    { integrated: [{ ...first, commit: "combined" }, combined] },
    ...["first", "combined", "base", "unknown"].map(base => ({
      integrated: [first, { ...combined, worker: { base, commit: "other" } }],
    })),
    { head: "last", integrated: [...source.integrated, { id: "B", commit: "last" }] },
  ];
  for (const patch of invalid) expect(() => forkPlan({ ...source, ...patch }, "base", ports)).toThrow();
});

test("deferred work keeps the checked-ticket barrier and the final verification obligation", () => {
  const source: State = {
    ...blocked(), notes: [], documentation: undefined, head: "second",
    tickets: [
      tickets[0], { ...tickets[1], verification: "deferred" },
      { id: "C", title: "Expiry", body: "Show expiry.", dependsOn: [], verification: "deferred" },
      { id: "D", title: "Verify", body: "Run checks.", dependsOn: ["B", "C"], verification: "integrate" },
    ],
    integrated: [{ id: "A", commit: "first" }, { id: "C", commit: "second" }],
  };
  const copy = forkPlan(source, "base", ports);
  expect(copy.tickets).toEqual(source.tickets);
  expect(copy.documentation).toBeUndefined();
  const early = { ...source, integrated: source.integrated.slice(1) };
  expect(() => forkPlan(early, "base", ports)).toThrow("dependencies");
  const gate = { ...source, integrated: [...source.integrated, { id: "D", commit: "gate" }], head: "gate" };
  expect(() => forkPlan(gate, "base", ports)).toThrow("dependencies");
});
