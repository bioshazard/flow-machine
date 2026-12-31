import { expect, test } from "bun:test";
import { open } from "../compose.ts";
import type { Executor, Job } from "../application/ports.ts";
import { accept, type Planning, type Question } from "../domain/planning.ts";
import { project } from "./subscriptions.ts";

const terms: Question = { id: "terms", title: "Terms", kind: "research", question: "When do monthly and annual plans expire?", blockedBy: [] };
const receipt: Question = { id: "receipt", title: "Receipt", kind: "grilling", question: "What should receipts say?", blockedBy: ["terms"] };
const progress = { kind: "handoff", text: "Monthly plans last until renewal. Check the annual terms next.",
  markdown: "Monthly plans last until renewal. [1]", citations: ["monthly.md"] };
const final = { kind: "found", text: "All plans last until renewal.", markdown: "Annual plans last until renewal. [1]", citations: ["annual.md"] };
const chart = { kind: "draft" as const, text: "Review these questions.", destination: "", notes: "", reopen: [], fog: [], questions: [terms, receipt] };

function setup({ repo, dir }: ReturnType<typeof project>, exhaust: number[]) {
  const jobs: Extract<Job, { slot: "research" }>[] = [];
  const executor: Executor = async (job, _, __, ___, ____, hooks, policy) => {
    switch (job.slot) {
      case "interview": return { kind: "wayfinder", text: "Plan cancellation." };
      case "plan": return chart;
      case "research":
        jobs.push(job);
        expect(policy?.limits?.toolCalls).toBe(120);
        if (exhaust.includes(jobs.length)) hooks.turn(600_001);
        return jobs.length === 1 ? progress : final;
      case "grill":
        expect(job.prerequisites[0]).toMatchObject({ text: final.text, citations: [...progress.citations, ...final.citations] });
        return { kind: "ask", text: receipt.question, followUp: [] };
      default: throw new Error("Unexpected work");
    }
  };
  const connect = (resume = false) => open({ repo, id: "expiry", dir, executor, check: ["true"], resume });
  async function begin() {
    const app = connect();
    try {
      await app.turn({ type: "say", text: "Plan cancellation." });
      const draft = await app.turn({ type: "say", text: "Yes" });
      const state = await app.turn({ type: "say", text: "/review save " + draft.map!.pending!.id });
      expect(app.tickets.read("decision", terms.id)?.status).toBe("open");
      expect(state.map?.decisions).toEqual([]);
      expect(state.message).toContain("Research paused");
      expect(jobs).toHaveLength(1);
      return state;
    } finally { await app.close(); }
  }
  return { connect, begin, jobs };
}

test("a cited handoff survives restart and a hard stop, and cannot unblock a dependent question", async () => {
  using p = project();
  const f = setup(p, [2]);
  const paused = await f.begin();
  expect(paused.message).toContain("/research terms");
  expect(JSON.stringify(paused)).not.toContain(progress.markdown);
  const interrupted = f.connect(true);
  try {
    expect(interrupted.researchIndex!()).toMatchObject([{ id: "terms", draft: true }]);
    expect(await interrupted.readResearch!("terms")).toContain(progress.markdown);
    await interrupted.turn({ type: "say", text: "/map" });
    expect(f.jobs).toHaveLength(1);
    const state = await interrupted.turn({ type: "resume" });
    expect(state.message).toContain("last saved handoff");
    expect(state.map?.drafts).toEqual(paused.map?.drafts);
    expect(interrupted.tickets.read("decision", terms.id)?.status).toBe("open");
  } finally { await interrupted.close(); }
  const next = f.connect(true);
  try {
    const state = await next.turn({ type: "resume" });
    expect(state.map?.active).toBe(receipt.id);
    expect(state.map?.drafts).toEqual([]);
    expect(f.jobs.map(j => j.handoff)).toEqual([undefined, progress.text, progress.text]);
    expect(JSON.stringify(f.jobs)).not.toContain(progress.markdown);
    expect(next.tickets.read("decision", terms.id)?.status).toBe("resolved");
    const note = await next.readResearch!("terms");
    for (const part of [progress.markdown, "[1] monthly.md", final.markdown, "[1] annual.md"]) expect(note).toContain(part);
  } finally { await next.close(); }
});

test("hard exhaustion with no saved evidence stops cleanly and supports narrowing the brief", async () => {
  using p = project();
  const f = setup(p, [1]);
  expect((await f.begin()).message).toContain("from the start");
  const next = f.connect(true);
  try {
    expect(await next.readResearch!("terms")).toBeUndefined();
    expect(next.researchIndex!()).toEqual([]);
    const state = await next.turn({ type: "say", text: "Split monthly and annual research." });
    expect(state.map?.pending?.proposal.type).toBe("chart");
    expect(f.jobs).toHaveLength(1);
  } finally { await next.close(); }
});

test("draft evidence is discarded on scope changes and kept for unrelated edits", () => {
  const map: Planning = { ...chart, destination: "Cancellation", serial: 1, revision: 1, conversation: [], decisions: [],
    drafts: [{ id: terms.id, text: progress.text, citations: progress.citations, ref: "private" }],
    waiting: [{ id: terms.id, reason: progress.text, interrupted: true }] };
  for (const change of [{ notes: "Annual only" }, { destination: "Only trials" },
    { questions: [{ ...terms, question: "Do trials expire?" }] }]) {
    const next = accept(map, { type: "chart", chart: { ...chart, ...change } });
    expect(next.drafts).toEqual([]);
    expect(next.waiting).toEqual([]);
  }
  const same = accept(map, { type: "chart", chart: { ...chart, questions: [{ ...receipt, title: "Email" }] } });
  expect(same.drafts).toEqual(map.drafts);
});
