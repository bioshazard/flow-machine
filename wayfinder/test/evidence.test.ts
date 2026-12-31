import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { decisionReader, evidenceFor, planningContext } from "../application/evidence.ts";
import type { Executor, State } from "../application/ports.ts";
import { open, projectState } from "../compose.ts";
import type { Question } from "../domain/planning.ts";
import { implement, project, testing, tickets } from "./subscriptions.ts";

const objects = { get(): never { throw new Error("Unexpected object lookup."); } };
const terms: Question = { id: "terms", title: "Terms", kind: "research", question: "When do paid terms end?", blockedBy: [] };
const access: Question = { id: "access", title: "Access", kind: "grilling", question: "Keep paid access?", blockedBy: ["terms"] };
const stores: Question = { id: "stores", title: "Stores", kind: "grilling", question: "Cancel app store renewals?", blockedBy: [] };

test("only an explicit request for the pending draft writes its full review outside the project", async () => {
  using p = project();
  const executor: Executor = async job => {
    if (job.slot === "interview") return { kind: "wayfinder", text: "Plan cancellation." };
    if (job.slot === "plan") return { kind: "draft", text: "Review scope.", destination: "", notes: "", reopen: [], fog: [],
      questions: [terms, access] };
    throw new Error("Unexpected work.");
  };
  const app = open({ repo: p.repo, dir: p.dir, id: "review", executor, check: ["true"] });
  const say = (text: string) => app.turn({ type: "say", text });
  try {
    await say("Plan cancellation.");
    const draft = await say("Yes.");
    const id = draft.map!.pending!.id;
    const dir = join(projectState(p.repo, p.dir).dir, "objects");
    const stale = await say("/review save stale");
    expect(await app.draftPath!("stale")).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
    const path = await app.draftPath!(id);
    expect(dirname(path!)).toBe(dir);
    expect(readFileSync(path!, "utf8")).toBe(draft.message);
    expect(app.state()).toEqual(stale);
    await say("/review discard " + id);
    expect(await app.draftPath!(id)).toBeUndefined();
  } finally { await app.close(); }
});

test("grilling indexes other tickets once and reads the same revision even after a replan", async () => {
  const current = { ...stores, blockedBy: [access.id] };
  const answer = { id: terms.id, title: terms.title, kind: "answer" as const,
    text: "Keep paid access. " + "Further detail. ".repeat(15), citations: ["terms.md"] };
  const prerequisite = { ...answer, id: access.id, title: access.title, text: "Honor the agreement." };
  const { index, readPlanningTicket: read } = planningContext({
    revision: 1, serial: 1, destination: "Cancel", notes: "", fog: [], conversation: [],
    questions: [terms, access, current], decisions: [answer, prerequisite],
  }, objects, current);
  expect(index.questions.map(q => q.id)).toEqual([terms.id, access.id]);
  expect(index.decisions).toHaveLength(1);
  expect(index.decisions[0].gist).toHaveLength(160);
  expect(index.decisions[0].gist).toEndWith("…");
  expect(JSON.stringify(index)).not.toContain("terms.md");
  await expect(read!(current.id)).rejects.toThrow("No planning ticket");
  index.questions[1].blockedBy.length = 0;
  expect(await read!(access.id)).toEqual({ question: access, decision: prerequisite });
  const original = answer.text;
  answer.text = "Revised";
  expect((await read!(terms.id)).decision!.text).toBe(original);
});

test("the reader is scoped to the saved answers at invocation, even when the next decision is pending", async () => {
  const state: State = { phase: "mapping", message: "", conversation: [], integrated: [] };
  expect(decisionReader(state, objects)).toBeUndefined();
  const answer = { id: terms.id, title: terms.title, kind: "answer" as const, text: "At expiry.", citations: ["terms.md"] };
  state.map = {
    revision: 2, serial: 3, destination: "Cancel", notes: "", fog: [], questions: [terms, access], decisions: [answer],
    conversation: [{ role: "user", text: "Private interview" }],
    pending: { id: "draft", proposal: { type: "decision", followUp: [],
      decision: { id: access.id, title: access.title, text: "Tentative answer", kind: "answer", citations: [] } } },
  };
  const read = decisionReader(state, objects)!;
  await expect(read(access.id)).rejects.toThrow("No settled decision");
  await expect(read("other-effort")).rejects.toThrow("No settled decision");
  expect(JSON.stringify(evidenceFor(state))).not.toMatch(/Private interview|Tentative answer/);
  (await read(terms.id)).citations.push("invented");
  answer.text = "Revised";
  expect(await read(terms.id)).toEqual({ id: terms.id, title: terms.title, kind: "answer", text: "At expiry.",
    citations: ["terms.md"], question: terms.question, blockedBy: [] });
  expect((await decisionReader(state, objects)!(terms.id)).text).toBe("Revised");
});

test("a terse spec preserves exclusions, assumptions and access to the policy rationale after reconnect", async () => {
  using p = project();
  const assumption = "Paid terms run through the end of the month.";
  const rationale = "Keep access because the customer prepaid.";
  const consulted: string[] = [];
  const executor: Executor = async (job, _, _model, cwd, _signal, _meter, policy) => {
    if (job.slot === "slice" || job.slot === "implement" || job.slot === "specReview") {
      expect(job.decisions).toEqual([
        { id: stores.id, title: stores.title, kind: "exclude", exclusion: stores.question + " · Separate billing team." },
        { id: terms.id, title: terms.title, kind: "assumption" },
        { id: access.id, title: access.title, kind: "answer" },
      ]);
      expect(job.references).toEqual([{ title: terms.title, citations: [], assumption }]);
      expect(JSON.stringify(job)).not.toContain(rationale);
      expect(JSON.stringify(job)).not.toContain("Private interview");
      expect(await policy?.readDecision?.(access.id)).toEqual({ id: access.id, title: access.title, question: access.question,
        kind: "answer", blockedBy: [terms.id], text: rationale, citations: [] });
      consulted.push(job.slot);
    } else expect(policy?.readDecision).toBeUndefined();
    switch (job.slot) {
      case "interview": return { kind: "wayfinder", text: "Settle cancellation." };
      case "plan": return { kind: "draft", text: "Decide scope", destination: "", notes: "", reopen: [], fog: [],
        questions: [terms, access, stores] };
      case "research": return { kind: "blocked", text: "Terms unavailable", markdown: "", citations: [] };
      case "grill": return !job.conversation.length ? { kind: "ask", text: job.question.question, followUp: [] }
        : { kind: "answer", text: job.question.id === terms.id ? assumption : rationale, followUp: [] };
      case "spec": return { title: "Cancellation", body: "Stop renewal.", testing };
      case "slice": return { tickets: [tickets[0]] };
      case "implement":
        implement(cwd!, "A");
        return { kind: "candidate", text: "Done" };
      case "specReview": return { findings: [], question: "", summary: "Meets scope." };
      case "standardsReview": return { findings: [], observations: [], summary: "No violations." };
      default: throw new Error("Unexpected job " + job.slot);
    }
  };
  const options = { repo: p.repo, dir: p.dir, id: "policy", executor, check: [process.execPath, "check.js"] };
  const plan = open(options);
  const say = (text: string) => plan.turn({ type: "say", text });
  const save = () => say("/review save " + plan.state().map!.pending!.id);
  let proposal;
  try {
    await say("Cancel subscriptions.");
    await say("Yes, map the cancellation policy.");
    expect((await save()).map?.active).toBe(stores.id);
    await say("/skip Separate billing team.");
    expect((await save()).message).toContain("Terms unavailable");
    await say("Assume paid terms last through the end of the month.");
    expect((await save()).map?.active).toBe(access.id);
    await say("Private interview. Keep access.");
    const draft = await save();
    proposal = await plan.turn({ type: "confirmTesting", id: draft.testingId! });
  } finally { plan.close(); }
  const delivery = open({ ...options, resume: true });
  try {
    const result = await delivery.turn({ type: "approve", revision: proposal.revision!, build: true });
    expect(result.phase).toBe("delivered");
    expect(consulted).toEqual(["slice", "implement", "specReview"]);
  } finally { delivery.close(); }
});

test("a handed-off ticket can open only the research captured by its approved assignment", async () => {
  const decision = { ...terms, kind: "answer" as const, text: "At expiry.", citations: ["terms.md"], researchRef: "original" };
  const state: State = { phase: "working", message: "", conversation: [], integrated: [],
    source: { reference: "assignment", revision: "plan", context: { decisions: [decision] } } };
  const reads: string[] = [];
  const read = decisionReader(state, { async get(ref) { reads.push(ref); return "Expiry is exclusive. [1]"; } })!;
  decision.researchRef = "edited";
  expect(JSON.stringify(evidenceFor(state))).not.toContain("edited");
  await expect(read("other")).rejects.toThrow("No settled decision");
  expect(reads).toEqual([]);
  const result = await read(terms.id);
  expect(result.research).toBe("Expiry is exclusive. [1]");
  expect(result).not.toHaveProperty("researchRef");
  expect(reads).toEqual(["original"]);
});
