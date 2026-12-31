import { expect, test } from "bun:test";
import { preview } from "../../application/mapping.ts";
import type { Chart, Decision, Planning, Proposal, Question } from "../../domain/planning.ts";
import { draftSummary } from "./draft.ts";

const access: Question = { id: "access", title: "Paid access", question: "When does access end?",
  blockedBy: [], kind: "grilling" };
const undo: Question = { id: "undo", title: "Undo", question: "Can I undo?", blockedBy: ["access"], kind: "grilling" };
const answer: Decision = { id: "access", title: access.title, kind: "answer", citations: [], text: "Keep paid access." };
const map: Planning = { destination: "Web cancellation", notes: "", questions: [access], decisions: [],
  revision: 1, serial: 0, conversation: [], fog: [] };
const chart: Chart = { kind: "draft", text: "Check renewal terms.", destination: "", notes: "", questions: [], fog: [], reopen: [] };

test("a decision shows the proposed answer and effect without replaying its notes or later sections", () => {
  const decision: Decision = { ...answer, text: "## Policy\n\nKeep **paid** access\nuntil renewal.\n\nMore details.",
    notes: [{ kind: "term", title: "Access", context: "", body: "Full definition." }] };
  const proposal: Proposal = { type: "decision", decision, followUp: [] };
  const summary = draftSummary(map, proposal);
  expect(summary).toContain("Decision · Paid access");
  expect(summary).toContain("Keep paid access until renewal.");
  expect(summary).toContain("1 proposed note");
  expect(summary).toContain("Saving closes this question");
  expect(summary).toContain("Saving sends these decisions to the spec writer");
  expect(summary).not.toContain("More details.");
  expect(summary).not.toContain("Full definition.");
  expect(preview(map, proposal)).toContain("Full definition.");
});

test("an exclusion keeps the new effort warning and an assumption stays visibly unverified", () => {
  const summary = draftSummary(map, { type: "decision", decision: { ...answer, kind: "exclude", text: "Outside scope." }, followUp: [] });
  expect(summary).toContain("Revisiting it requires a new effort.");
  const assumption = draftSummary({ ...map, questions: [access, undo] },
    { type: "decision", decision: { ...answer, kind: "assumption" }, followUp: ["Trial users"] });
  expect(assumption).toContain("Unverified assumption · Paid access");
  expect(assumption).toContain("1 follow-up · Trial users");
  expect(assumption).toContain("Saving pauses other questions for replanning.");
});

test("an initial map shows the destination, open work and research that saving can start", () => {
  const terms: Question = { ...access, id: "terms", title: "Billing terms", kind: "research" };
  const summary = draftSummary({ ...map, revision: 0, questions: [] },
    { type: "chart", chart: { ...chart, questions: [terms, { ...access, blockedBy: ["terms"] }], fog: ["Receipts"] } });
  expect(summary).toContain("Web cancellation");
  expect(summary).toContain("Check renewal terms.");
  expect(summary).toContain("2 open questions · 1 unresolved topic");
  expect(summary).toContain("Saving can start research");
  expect(summary).not.toContain(access.question);
});

test("a map amendment includes dependent decisions that reopen even if the planner omitted them", () => {
  const saved = { ...map, questions: [access, undo], decisions: [answer, { ...answer, id: undo.id, title: undo.title }] };
  const summary = draftSummary(saved, { type: "chart", chart: { ...chart, reopen: ["access"] } });
  expect(summary).toContain("Saving reopens 2 decisions · Paid access, Undo");
  expect(summary).toContain("2 open questions");
  expect(summary).not.toContain("spec writer");
});

test("long titles, answers and follow-ups cannot crowd out the consequences of saving", () => {
  const long = "A very long description. ".repeat(100);
  const summary = draftSummary({ ...map, questions: [access, undo] }, { type: "decision",
    decision: { ...answer, title: long, text: "- Keep paid access. " + long }, followUp: Array(100).fill(long) });
  expect(summary).toContain("Keep paid access.");
  expect(summary).toContain("100 follow-ups");
  expect(summary).toContain("Saving pauses other questions");
  expect(summary.length).toBeLessThan(900);
});
