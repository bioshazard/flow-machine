import { arr, lit, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import { note } from "./documents.ts";
import { activePrototype, type ActivePrototype } from "./prototypes.ts";

const text = str({ minLength: 1 });
const conversation = arr(obj({ role: oneOf(["user", "assistant"]), text }));
const ticket = {
  id: text, title: text, blockedBy: arr(text),
  kind: oneOf(["grilling", "research", "task", "prototype-logic", "prototype-ui"]),
};
const resolution = { id: text, title: text, kind: oneOf(["answer", "assumption", "exclude"]) };
const question = obj({ ...ticket, question: text });
const decision = obj({ ...resolution, text, citations: arr(text), notes: opt(arr(note)) });
const context = { destination: text, notes: str() };
const focus = { ...context, question, prerequisites: arr(decision) };
const questions = arr(obj({ ...ticket, waiting: opt(lit(true)), researchScope: opt(text) }));
const decisions = arr(obj({ ...resolution, gist: opt(text), assumption: opt(text), exclusion: opt(text) }));

export const inputs = {
  plan: obj({ slot: lit("plan"), ...context, fog: arr(text), questions, decisions, conversation, priorAgreement: opt(text),
    validationError: opt(text) }),
  grill: obj({ slot: lit("grill"), ...focus, conversation, questions: opt(questions), decisions: opt(decisions),
    prototype: opt(activePrototype), approvedNotes: opt(arr(note)) }),
  research: obj({ slot: lit("research"), ...focus, handoff: opt(text) }),
};
function chart(reopen = arr(text)) {
  return obj({ kind: oneOf(["clarify", "draft"]), text, destination: str(), notes: str(), fog: arr(text), questions: arr(question), reopen });
}

// The published shape is stable. A particular request can reopen only in-scope decisions.
export function planSchema(decisions: readonly Pick<Decision, "id" | "kind">[]) {
  const ids = decisions.filter(d => d.kind !== "exclude").map(d => d.id);
  return chart(ids.length ? arr(oneOf(ids)) : arr(text, { maxItems: 0 }));
}

const grill = { kind: oneOf(["ask", "pause", "answer", "exclude", "replan", "prototype-logic", "prototype-ui"]), text, followUp: arr(text) };
export const grillSchema = obj({ ...grill, notes: arr(note) });

export const schemas = {
  plan: chart(),
  grill: obj({ ...grill, notes: opt(arr(note)) }),
  research: obj({ kind: oneOf(["found", "handoff", "blocked"]), text, markdown: str(), citations: arr(text) }),
};

export type Question = Static<typeof question>;
export type Decision = Static<typeof decision> & { researchRef?: string };
export class ResearchExhausted extends Error {}
export class InvalidChart extends Error {}
export type ResearchDraft = { id: string; text: string; citations: string[]; ref: string };
type PlanningDetail = { question: Question; decision?: Decision; waiting?: string; research?: string };
export type ReadPlanningTicket = (id: string) => PlanningDetail | Promise<PlanningDetail>;
export type Chart = Static<typeof schemas.plan>;
export type Proposal =
  | { type: "chart"; chart: Chart }
  | { type: "decision"; decision: Decision; followUp: string[] };

export type Planning = Pick<Static<typeof inputs.plan>, "destination" | "notes" | "fog" | "conversation"> & {
  questions: Question[];
  decisions: Decision[];
  revision: number; serial: number;
  active?: string;
  paused?: true;
  withoutDemo?: true;
  scenario?: Pick<ActivePrototype, "kind" | "brief">;
  reassess?: true;
  waiting?: { id: string; reason: string; interrupted?: true }[];
  drafts?: ResearchDraft[];
  pending?: { id: string; proposal: Proposal };
};

export function validateResearch(result: Static<typeof schemas.research>) {
  if (result.kind === "handoff" && result.text.length > 4_000) throw new Error("Keep the research handoff under 4,000 characters.");
  if (result.kind === "blocked") {
    if (!result.text.trim()) throw new Error("Blocked research must explain what is missing.");
    if (result.markdown.trim() || result.citations.length) throw new Error("Blocked research cannot publish a note.");
    return;
  }
  if (!result.citations.length || result.citations.some(c => !c.trim())) {
    throw new Error("Research needs a verified citation.");
  }
  // Count references in prose. Code samples and indexes like items[0] can
  // contain bracketed numbers unrelated to the verified source list.
  const prose = result.markdown.replace(/(```|~~~|``|`)[\s\S]*?\1/g, " ");
  const marker = /(?<![\p{L}\p{N}_$])\[(\d+)\]/gu;
  if (!result.text.trim() || !/[\p{L}\p{N}]/u.test(prose.replace(marker, ""))) {
    throw new Error("Research needs a short answer and a supporting note.");
  }
  const markers = new Set(Array.from(prose.matchAll(marker), match => match[1]));
  if (markers.size !== result.citations.length || result.citations.some((_, i) => !markers.has(String(i + 1)))) {
    throw new Error("Cite each source by number in the research note.");
  }
}

export function frontier(map: Planning) {
  if (map.reassess) return [];
  const done = new Set(map.decisions.map(d => d.id));
  return map.questions.filter(q => !done.has(q.id) && !waitingFor(map, q) && q.blockedBy.every(id => done.has(id)));
}

export function waitingFor(map: Planning, question: Question) {
  return map.waiting?.find(w => w.id === question.id)?.reason;
}

export function sameQuestion(a: Question, b: Question) {
  return a.title === b.title && a.question === b.question && a.kind === b.kind &&
    a.blockedBy.length === b.blockedBy.length && a.blockedBy.every(id => b.blockedBy.includes(id));
}

// Omission never deletes a question. A survey can amend the graph but
// only the host can carry answers forward, in prerequisite order.
export function validateChart(map: Planning, chart: Chart) {
  const existing = new Map(map.questions.map(q => [q.id, q]));
  const updated = new Map(existing);
  for (const q of chart.questions) updated.set(q.id, q);
  const questions = [...updated.values()];
  if (!map.revision && !questions.length && !chart.fog.length) throw new InvalidChart("No open questions. Use /back to continue the interview.");
  if (new Set(chart.questions.map(q => q.id)).size !== chart.questions.length || questions.some(q =>
    !q.id.trim() || !q.title.trim() || !q.question.trim() || q.blockedBy.some(id => !updated.has(id)) ||
    new Set(q.blockedBy).size !== q.blockedBy.length)) {
    throw new InvalidChart("Each question needs a unique ID, title, question and known prerequisites.");
  }
  for (const q of questions) {
    if (q.kind !== "research" && q.kind !== "task") continue;
    if (!questions.some(d => d.blockedBy.includes(q.id) && (q.kind === "research" ? d.kind === "grilling" : d.kind !== "task"))) {
      throw new InvalidChart(q.title + " must unblock " + (q.kind === "research" ? "a grilling question." : "a decision."));
    }
  }
  const reopen = new Set(chart.reopen);
  const excluded = new Set(map.decisions.filter(d => d.kind === "exclude").map(d => d.id));
  if (chart.reopen.some(id => !map.decisions.some(d => d.id === id))) {
    throw new InvalidChart("Only settled questions can be reopened.");
  }
  const done = new Set<string>();
  while (done.size < questions.length) {
    const next = questions.find(q => !done.has(q.id) && q.blockedBy.every(id => done.has(id)));
    if (!next) throw new InvalidChart("Cyclic planning dependencies.");
    const old = existing.get(next.id);
    const changed = !old || !sameQuestion(old, next);
    // A scope boundary survives even when an earlier answer changes.
    if (excluded.has(next.id)) {
      if (changed || reopen.has(next.id)) throw new InvalidChart(next.title + " is out of scope. Start a new effort to revisit it.");
    } else if (changed || next.blockedBy.some(id => reopen.has(id))) reopen.add(next.id);
    done.add(next.id);
  }
  const scopeChanged = (chart.destination.trim() || map.destination) !== map.destination || chart.notes !== map.notes;
  return { questions, decisions: map.decisions.filter(d => !reopen.has(d.id)),
    ...(map.drafts && { drafts: map.drafts.filter(d => !scopeChanged && !reopen.has(d.id)) }),
    waiting: (map.waiting ?? []).filter(w => !reopen.has(w.id) && !(scopeChanged && w.interrupted)) };
}

export function accept(map: Planning, proposal: Proposal): Planning {
  const { pending, active, paused, reassess, withoutDemo, scenario, ...rest } = map;
  const next = { ...rest, revision: map.revision + 1, conversation: [] };
  if (proposal.type === "chart") {
    const { destination, notes, fog } = proposal.chart;
    return { ...next, destination: destination.trim() || map.destination, notes, fog, ...validateChart(map, proposal.chart) };
  }
  const saved = { ...next, decisions: [...map.decisions, proposal.decision], fog: [...map.fog, ...proposal.followUp],
    ...(map.drafts && { drafts: map.drafts.filter(d => d.id !== proposal.decision.id) }),
    waiting: (map.waiting ?? []).filter(w => w.id !== proposal.decision.id) };
  // Earlier uncertainties may already have answers by the last decision.
  // Reconcile them once, through a reviewed chart. A chart never retriggers
  // this check. A new topic raised at the end still goes to the person.
  const last = saved.decisions.length === saved.questions.length;
  const reassessMap = last ? map.fog.length : proposal.followUp.length;
  return reassessMap ? { ...saved, reassess: true } : saved;
}
