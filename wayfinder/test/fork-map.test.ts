import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { digest } from "../../lib/runshape/core/index.ts";
import { localObjects } from "../adapters/objects.ts";
import { checkpoint, readIdleCheckpoint } from "../adapters/sqlite.ts";
import { forkMap } from "../application/fork-map.ts";
import { mapAgreement } from "../application/mapping.ts";
import type { Executor, State } from "../application/ports.ts";
import { saveCheckpoint } from "../application/tickets.ts";
import { open, projectState } from "../compose.ts";
import { release } from "../release.ts";
import { project, spec } from "./subscriptions.ts";

const id = crypto.randomUUID();
const saved: State = {
  phase: "mapping", route: "wayfinder", message: "Decision saved.", integrated: [],
  conversation: [{ role: "user", text: "Support cancellation for monthly and annual subscriptions." }],
  notes: [{ kind: "term", context: "", title: "Expiry", body: "Last paid day." }],
  sourceFindings: [{ kind: "found", text: "A subscription has a renewal date.", unresolved: [] }],
  map: {
    revision: 2, serial: 3, destination: "Cancel online.", notes: "Keep access through expiry.", fog: [],
    conversation: [], questions: [
      { id: "channel", title: "Channel", kind: "grilling", question: "Where can users cancel?", blockedBy: [] },
      { id: "terms", title: "Terms", kind: "research", question: "Which terms apply to each plan?", blockedBy: [] },
      { id: "access", title: "Access", kind: "grilling", question: "Allow undo?", blockedBy: ["terms"] },
    ],
    decisions: [{ id: "channel", title: "Channel", kind: "answer", text: "Web only.", citations: [] }],
  },
};

function source(p: ReturnType<typeof project>, state = saved) {
  const { dir } = projectState(p.repo, p.dir);
  const old = release("previous", () => []);
  old.graph.artifact = digest("previous executable");
  const store = checkpoint(dir, id, old, "workflow", { large: "l", medium: "m", small: "s" }, ["old"])!;
  saveCheckpoint(store, state, undefined, "private planning history");
  return { dir, store };
}

test("a project-local map read never creates state, recovers interrupted runs or reads through an active lease", async () => {
  using p = project();
  expect(() => readIdleCheckpoint(p.dir, id)).toThrow("No matching effort");
  expect(existsSync(p.dir)).toBe(false);
  const { dir, store } = source(p);
  const release = await store.acquire();
  try { expect(() => readIdleCheckpoint(dir, id)).toThrow("unfinished work"); }
  finally { await release(); }
  expect(readIdleCheckpoint(dir, id)).toEqual(saved);
  store.emit({ type: "run.start", at: 1, run: "interrupted", researchJob: "terms" });
  store.close();
  const path = join(dir, "efforts.sqlite");
  const before = readFileSync(path);
  expect(() => readIdleCheckpoint(dir, id)).toThrow("unfinished work");
  expect(readFileSync(path).equals(before)).toBe(true);
});

function complete(researchRef: string) {
  const map = structuredClone(saved.map!);
  map.decisions.push(
    { id: "terms", title: "Terms", kind: "answer", text: "Both plans.", citations: ["policy.md"], researchRef },
    { id: "access", title: "Access", kind: "answer", text: "Undo until expiry.", citations: [] },
  );
  return { ...saved, phase: "mapped" as const, map, agreement: mapAgreement(map) };
}

test("an incomplete or inconsistent map cannot skip to drafting", () => {
  const state = complete("source");
  const { map } = state;
  for (const change of [
    { fog: ["Unknown policy"] }, { waiting: [{ id: "terms", reason: "Access" }] },
    { drafts: [{ id: "terms", text: "Pending", citations: ["policy.md"], ref: "draft" }] },
    { reassess: true as const }, { decisions: map.decisions.slice(0, 2) },
    { decisions: map.decisions.map(d => ({ ...d, text: " " })) },
    { decisions: map.decisions.map(d => ({ ...d, researchRef: undefined })) },
    { decisions: map.decisions.map(d => ({ ...d, title: "Wrong title" })) },
  ]) {
    const next = { ...map, ...change };
    expect(() => forkMap({ ...state, map: next, agreement: mapAgreement(next) })).toThrow();
  }
  expect(() => forkMap({ ...state, agreement: "An unrelated agreement" })).toThrow("agreement");
  expect(() => forkMap({ ...state, approved: { revision: "old", build: true } })).toThrow();
});

test("a completed map resumes directly into spec review with the same evidence and no build authority", async () => {
  using p = project();
  const objects = localObjects(join(p.dir, "objects"));
  const state = complete(objects.put("Both monthly and annual subscriptions are covered."));
  const { dir, store } = source(p, state);
  store.close();
  const slots: string[] = [];
  const executor: Executor = async (job, _, _model, _cwd, _signal, _hooks, policy) => {
    slots.push(job.slot);
    if (job.slot !== "spec") throw new Error("Unexpected work.");
    expect(policy?.planning?.history).toBeUndefined();
    expect(job.agreement).toBe(state.agreement);
    expect(job.agreement).not.toContain("researchRef");
    expect(job.approvedNotes).toEqual(saved.notes);
    expect((await policy?.readDecision?.("terms"))?.research).toContain("annual subscriptions");
    return spec;
  };
  const options = { repo: p.repo, dir: p.dir, id: "new", check: ["true"], executor, objects };
  const target = open(options);
  try {
    const copy = await target.forkMap!(id);
    expect(copy).toMatchObject({ phase: "mapped", map: state.map, agreement: state.agreement });
    expect(copy.message).toContain("/resume");
    expect(target.tickets.read("decision", "terms")?.status).toBe("resolved");
    expect(slots).toEqual([]);
  } finally { await target.close(); }
  const resumed = open({ ...options, resume: true });
  try {
    const draft = await resumed.turn({ type: "resume" });
    expect(slots).toEqual(["spec"]);
    expect(draft.phase).toBe("testing");
    expect(draft.approved).toBeUndefined();
    expect(draft.tickets).toBeUndefined();
    expect(readIdleCheckpoint(dir, id)).toEqual(state);
  } finally { await resumed.close(); }
});

test("copying requires an idle saved map and leaves the original records independent", () => {
  const map = saved.map!;
  for (const source of [
    { ...saved, map: { ...map, revision: 0 } },
    { ...saved, map: { ...map, active: "access" } },
    { ...saved, map: { ...map, conversation: saved.conversation } },
    { ...saved, map: { ...map, pending: { id: "draft", proposal: {
      type: "decision" as const, decision: map.decisions[0], followUp: [],
    } } } },
    { ...saved, prototype: { kind: "ui" as const, brief: "Try it." } },
    { ...saved, approved: { revision: "build", build: true } },
    { ...saved, map: { ...map, decisions: [...map.decisions, map.decisions[0]] } },
  ]) expect(() => forkMap(source)).toThrow();
  const copy = forkMap(saved);
  copy.map!.decisions[0].text = "Mobile.";
  expect(saved.map!.decisions[0].text).toBe("Web only.");
  const interrupted = forkMap({ ...saved, map: { ...map,
    drafts: [{ id: "terms", text: "Private research", citations: ["one"], ref: "old" }],
    waiting: [{ id: "terms", reason: "Private research", interrupted: true }] } });
  expect(interrupted.map?.drafts).toBeUndefined();
  expect(interrupted.map?.waiting).toEqual([]);
});

test("a new release copies accepted records and reviews research scope before it dispatches any work", async () => {
  using p = project();
  const { dir, store } = source(p);
  store.close();
  const slots: string[] = [];
  const executor: Executor = async (job, _, _model, _cwd, _signal, _hooks, policy) => {
    slots.push(job.slot);
    if (job.slot !== "plan") throw new Error("Unexpected work.");
    expect(job.conversation).toEqual([]);
    expect(policy?.planning?.history).toBeUndefined();
    expect(job.decisions[0].gist).toBe("Web only.");
    expect(job.questions.filter(q => q.researchScope).map(q => q.researchScope)).toEqual([saved.map!.questions[1].question]);
    expect((await policy?.readPlanningTicket?.("terms"))?.question.question).toBe(saved.map!.questions[1].question);
    return { kind: "draft", text: "Split the research.", destination: "", notes: saved.map!.notes,
      questions: [], reopen: [], fog: [] };
  };
  const options = { repo: p.repo, dir: p.dir, id: "new", check: ["true"], executor };
  const target = open(options);
  try {
    await expect(target.forkMap!("other")).rejects.toThrow();
    const state = await target.forkMap!(id);
    expect(state).toEqual(forkMap(saved));
    expect(state.map?.reassess).toBe(true);
    expect(state.message).toContain("/resume");
    expect(target.tickets.read("decision", "channel")).toMatchObject({ status: "resolved", answer: "Web only." });
    expect(target.tickets.read("decision", "terms")?.status).toBe("open");
    expect(slots).toEqual([]);
    await expect(target.forkMap!(id)).rejects.toThrow();
  } finally { await target.close(); }
  const resumed = open({ ...options, resume: true });
  try {
    expect((await resumed.turn({ type: "resume" })).map?.pending?.proposal.type).toBe("chart");
    expect(slots).toEqual(["plan"]);
    expect(readIdleCheckpoint(dir, id)).toEqual(saved);
  } finally { await resumed.close(); }
});
