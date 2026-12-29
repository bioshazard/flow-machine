import type { Output } from "../domain/contracts.ts";
import type { Planning, Question, ReadPlanningTicket } from "../domain/planning.ts";
import { noteContext } from "./documents.ts";
import type { Invocation, Invoke, Job, ObjectStore, ReadDecision, SettledDecision, State } from "./ports.ts";

// Keep external findings with the accepted reply, even when its private
// transcript is discarded. A rejected invocation leaves the checkpoint alone.
export async function withScouts<J extends Extract<Job, { slot: "interview" | "plan" | "grill" }>>(
  invoke: Invoke, state: State, job: J, options: Invocation,
) {
  const findings: Output<"scout">[] = [...(state.sourceFindings ?? [])];
  const result = await invoke(job, {
    ...options,
    onSource(report) {
      if (report.kind === "blocked") return;
      const seen = findings.some(previous => previous.kind === report.kind && previous.text === report.text &&
        previous.unresolved.length === report.unresolved.length &&
        previous.unresolved.every((question, i) => question === report.unresolved[i]));
      if (!seen) findings.push(report);
    },
  });
  return { result, sources: findings.length ? { sourceFindings: findings } : {} };
}

// The accepted answer is the only source of its index entry.
function gist(text: string) {
  const line = text.trim().split(/[\r\n]/, 1)[0].replace(/\s+/g, " ");
  const chars = Array.from(line);
  return chars.length <= 160 ? line : chars.slice(0, 159).join("").trimEnd() + "…";
}

// Derive the visible index and the reader's authority from one snapshot.
// Grilling already has its own question. A prerequisite's answer is supplied
// in full, but its original question and dependencies are still useful.
export function planningContext(map: Planning, objects: Pick<ObjectStore, "get">, current?: Question) {
  const supplied = new Set(current?.blockedBy);
  const records = structuredClone(map.questions.filter(q => q.id !== current?.id));
  const byId = new Map(records.map(q => [q.id, q]));
  const answers = structuredClone(map.decisions.filter(d => byId.has(d.id)));
  const settled = new Map(answers.map(d => [d.id, d]));
  const waiting = new Map(map.waiting?.map(w => [w.id, w.reason]));
  const questions = records.map(({ id, title, kind, blockedBy, question }) => ({
    id, title, kind, blockedBy: [...blockedBy], ...(waiting.has(id) && { waiting: true as const }),
    ...(map.reassess && !current && kind === "research" && !settled.has(id) && { researchScope: question }),
  }));
  const decisions = answers.filter(d => !supplied.has(d.id)).map(({ id, title, kind, text }) => ({
    id, title, kind,
    ...(kind === "answer" && { gist: gist(text) }),
    ...(kind === "assumption" && { assumption: text }),
    ...(kind === "exclude" && { exclusion: byId.get(id)!.question + " · " + text }),
  }));
  const read: ReadPlanningTicket = async id => {
    const question = byId.get(id);
    if (!question) throw new Error("No planning ticket with that ID in this map.");
    const saved = settled.get(id);
    const reason = waiting.get(id);
    if (!saved) return structuredClone({ question, ...(reason && { waiting: reason }) });
    const { researchRef, ...decision } = saved;
    return structuredClone({ question, decision, ...(researchRef && { research: await objects.get(researchRef) }) });
  };
  return { index: { questions, decisions }, readPlanningTicket: questions.length ? read : undefined };
}

export function settledDecisions(s: Pick<State, "source" | "map">): SettledDecision[] {
  if (s.source) return s.source.context?.decisions ?? [];
  if (!s.map?.decisions.length) return [];
  const questions = new Map(s.map.questions.map(q => [q.id, q]));
  return s.map.decisions.map(d => {
    const { question, blockedBy } = questions.get(d.id)!;
    return { ...d, question, blockedBy };
  });
}

function indexedEvidence(s: State, settled: SettledDecision[]) {
  const decisions = settled.map(({ id, title, kind, text, question }) => ({
    id, title, kind,
    ...(kind === "exclude" && { exclusion: question + " · " + text }),
  }));
  return {
    ...noteContext(s),
    // An empty set explicitly retires the last prototype in a continuing session.
    ...(s.evidence && { evidence: s.evidence }),
    ...(decisions.length && { decisions }),
  };
}

// The spec already receives the settlement. Add just the index of cited notes
// it can open. Slicing and spec review also receive the source lists.
export function evidenceFor(s: State, specNotes?: SettledDecision[]) {
  if (specNotes) return indexedEvidence(s, specNotes);
  const settled = settledDecisions(s);
  const references = settled
    .filter(d => d.citations.length || d.kind === "assumption")
    .map(({ title, citations, kind, text }) => ({ title, citations, ...(kind === "assumption" && { assumption: text }) }));
  return { ...indexedEvidence(s, settled), ...(references.length && { references }) };
}

// Every ticket needs the constraints. Open citations and research by decision
// ID only when the assignment depends on that evidence.
export function implementationEvidence(s: State) {
  const settled = settledDecisions(s);
  const references = settled.filter(d => d.kind === "assumption")
    .map(({ title, text }) => ({ title, assumption: text, citations: [] }));
  return { ...indexedEvidence(s, settled), ...(references.length && { references }) };
}

// Capture only accepted answers and their questions for this invocation.
// Neither the current tracker nor a later map revision can replace them.
export function decisionReader(s: State, objects: Pick<ObjectStore, "get">): ReadDecision | undefined {
  return readSettled(settledDecisions(s), objects);
}

export function readSettled(settled: SettledDecision[], objects: Pick<ObjectStore, "get">): ReadDecision | undefined {
  if (!settled.length) return;
  const saved = new Map(structuredClone(settled).map(d => [d.id, d]));
  return async id => {
    const decision = saved.get(id);
    if (!decision) throw new Error("No settled decision with that ID in this map.");
    const { researchRef, ...answer } = decision;
    return structuredClone({ ...answer, ...(researchRef && { research: await objects.get(researchRef) }) });
  };
}
