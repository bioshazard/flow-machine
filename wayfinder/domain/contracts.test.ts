import { expect, test } from "bun:test";
import { compile } from "@earendil-works/pi-schema";
import { interviewSchema, priorVerdicts, retainedEvidence, schemas, validateInterview, validateScout, validateTickets, type Job, type Output, type Ticket } from "./contracts.ts";

const expand: Ticket = { id: "expand", title: "Expand", body: "Allow both forms.", dependsOn: [] };
const migrate: Ticket = { id: "migrate", title: "Migrate", body: "Move callers.", dependsOn: [expand.id], verification: "deferred" };
const contract: Ticket = { id: "contract", title: "Contract", body: "Remove the old form.", dependsOn: [migrate.id], verification: "deferred" };
const final: Ticket = { id: "final", title: "Verify", body: "Check all callers.", dependsOn: [migrate.id, contract.id], verification: "integrate" };

test("UI completion describes the page and leaves source files in the checkout", () => {
  const valid = compile(schemas.ui).check;
  const page = { route: "/billing", command: "bun dev", variants: [{ key: "A", name: "List" }, { key: "B", name: "Grid" }] };
  expect(valid(page)).toBe(true);
  expect(valid({ ...page, files: [{ path: "index.html", content: "<main/>" }] })).toBe(false);
});

test("strict slicing output keeps ordinary tickets unchanged and admits only the two wide-refactor roles", () => {
  const schema = JSON.parse(JSON.stringify(schemas.slice));
  for (const variant of schema.properties.tickets.items.anyOf) {
    expect(variant.required).toEqual(Object.keys(variant.properties));
    expect(variant.additionalProperties).toBe(false);
  }
  const valid = compile(schemas.slice).check;
  expect(valid({ tickets: [expand] })).toBe(true);
  expect(valid({ tickets: [expand, migrate, contract, final] })).toBe(true);
  for (const verification of ["checked", "skip", null, true]) {
    expect(valid({ tickets: [{ ...expand, verification }] })).toBe(false);
  }
  expect(valid({ tickets: [{ ...migrate, checked: true }] })).toBe(false);
});

test("deferred edits share exactly one terminal check covering every ticket", () => {
  validateTickets([expand]);
  validateTickets([final, contract, migrate, expand]);
  const edit = { ...migrate, dependsOn: [] };
  const verify = { ...final, dependsOn: [edit.id] };
  expect(() => validateTickets([edit, verify])).toThrow("at least two");
  expect(() => validateTickets([edit])).toThrow("exactly one");
  expect(() => validateTickets([expand, { ...final, dependsOn: [expand.id] }])).toThrow("exactly one");
  expect(() => validateTickets([edit, contract, final, { ...final, id: "again" }])).toThrow("exactly one");
  expect(() => validateTickets([edit, contract, { ...final, dependsOn: [contract.id] }])).toThrow("directly");
  expect(() => validateTickets([expand, edit, contract, final])).toThrow("all work");
  for (const id of [edit.id, verify.id]) {
    expect(() => validateTickets([edit, contract, final, { ...expand, dependsOn: [id] }])).toThrow("Checked tickets");
  }
  expect(() => validateTickets([edit, { ...verify, dependsOn: ["unknown"] }])).toThrow("missing");
  expect(() => validateTickets([{ ...edit, dependsOn: [verify.id] }, verify])).toThrow("Cyclic");
  expect(() => validateTickets([{ ...edit, dependsOn: [contract.id] }, contract, final])).toThrow("Cyclic");
});

test("both interview schemas accept an exact title or a complete note identity for withdrawal", () => {
  const entry = { kind: "term", context: "", title: "Account" };
  const answer = { kind: "question", text: "Anything else?", testing: [], notes: [] };
  for (const schema of [schemas.interview, interviewSchema(false, true)]) {
    const valid = compile(schema).check;
    expect(valid({ ...answer, withdraw: ["Cancellation", entry, { ...entry, kind: "adr", context: "billing" }] })).toBe(true);
    for (const selector of ["", { title: entry.title }, { ...entry, context: undefined }, { ...entry, kind: "note" },
      { ...entry, body: "New definition." }, { ...entry, path: "GLOSSARY.md" }]) {
      expect(valid({ ...answer, withdraw: [selector] })).toBe(false);
    }
  }
  expect(compile(interviewSchema(false)).check({ ...answer, withdraw: [entry] })).toBe(false);
});

test("a partial scout report separates the verified finding from specific open questions", () => {
  const valid = compile(schemas.scout).check;
  const text = "The billing team owns cancellation.";
  const unresolved = ["Who handles refunds?"];
  expect(valid({ kind: "partial", text, unresolved })).toBe(true);
  expect(valid({ kind: "partial", text })).toBe(false);
  expect(valid({ kind: "partial", text, unresolved, raw: "private" })).toBe(false);
  validateScout({ kind: "partial", text, unresolved });
  for (const gaps of [[], [...unresolved, " "]]) {
    expect(() => validateScout({ kind: "partial", text, unresolved: gaps })).toThrow("questions");
  }
  for (const kind of ["found", "blocked"] as const) {
    validateScout({ kind, text, unresolved: [] });
    expect(() => validateScout({ kind, text, unresolved })).toThrow("Only partial");
  }
  expect(() => validateScout({ kind: "partial", text: " ", unresolved })).toThrow("finding");
});

const demo = { kind: "logic", brief: "Show undo.", report: "Try undo.", commit: "demo", artifact: "one" } as const;
const undo = { ...demo, verdict: "Allow undo until expiry." };
const mapped = { ...undo, artifact: "two", questionId: "billing" };
const receipt = { ...undo, artifact: "three", brief: "Show receipts.", verdict: "Email a receipt." };
const evidence = [undo, mapped, receipt];
const interview: Job = { slot: "interview", plan: "approval", conversation: [{ role: "user", text: "Limit undo to a day." }],
  ...priorVerdicts(evidence) };
const revision = { kind: "spec", text: "Allow one day for undo.", testing: [], notes: [], supersede: [1] } satisfies Output<"interview">;

test("the interview can select only the numbered standalone decisions from this snapshot", () => {
  expect(priorVerdicts([mapped])).toEqual({});
  expect(interview.priorVerdicts).toEqual([
    { id: 1, brief: undo.brief, verdict: undo.verdict },
    { id: 2, brief: receipt.brief, verdict: receipt.verdict },
  ]);
  expect(retainedEvidence(evidence, [1])).toEqual([mapped, receipt]);
  expect(retainedEvidence(evidence, [2])).toEqual([undo, mapped]);
  expect(retainedEvidence(evidence, [2, 1])).toEqual([mapped]);
  const valid = compile(interviewSchema(false, false, interview.priorVerdicts)).check;
  expect(valid(revision)).toBe(true);
  expect(valid({ ...revision, supersede: [] })).toBe(true);
  expect(valid({ ...revision, supersede: [3] })).toBe(false);
  expect(valid({ ...revision, supersede: undefined })).toBe(false);
  expect(compile(interviewSchema(false)).check(revision)).toBe(false);
  for (const supersede of [[1, 1], [1, 3], [0]]) {
    expect(() => validateInterview(interview, { ...revision, supersede })).toThrow("distinct prototype");
  }
});

test("discussion, a new experiment and ticket edits cannot retire a saved verdict", () => {
  for (const kind of ["question", "present", "explain", "reslice", "wayfinder", "prototype-logic", "prototype-ui"] as const) {
    expect(() => validateInterview(interview, { kind, text: "What about B?", supersede: [1] })).toThrow("supersede");
  }
  const active = { ...interview, prototype: demo };
  const question = { kind: "question", text: "Anything else?", supersede: [1] } satisfies Output<"interview">;
  expect(() => validateInterview(active, { ...question, verdict: " " })).toThrow("supersede");
  validateInterview(active, { ...question, verdict: "Allow undo for a day." });
});
