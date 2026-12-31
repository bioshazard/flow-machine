import { showNotes } from "./documents.ts";
import { accept, frontier, sameQuestion, waitingFor, type Decision, type Planning, type Proposal, type Question } from "../domain/planning.ts";

// Delivery approvals, even stale ones, cannot become user answers.
export function isMappingInput(text: string): boolean {
  return text.length > 0 && (!text.startsWith("/") || text === "/map" ||
    /^\/next(?: .+)?$/.test(text) || /^\/skip .+/.test(text) || /^\/review (save|discard) \S+$/.test(text));
}

function list(title: string, entries: string[]) {
  return entries.length ? [title, ...entries.map(entry => "- " + entry)].join("\n") : "";
}

function describe(q: Question) {
  return q.title + " (" + q.kind + ") · " + q.question;
}

function record(d: Decision) {
  const label = d.kind === "assumption" ? "Unverified assumption · " : d.kind === "exclude" ? "Exclude · " : "";
  return label + d.title + " · " + d.text;
}

// Keep the spec writer's input identical on a first draft and a recovered
// handoff. Notes and research objects have their own scoped readers.
export function mapAgreement(map: Planning) {
  const { destination, notes } = map;
  const decisions = map.decisions.map(({ id, notes: _, researchRef, ...answer }) => ({
    question: map.questions.find(q => q.id === id)!.question, ...answer,
  }));
  return JSON.stringify({ destination, notes, decisions });
}

// A prototype has no ticket reader. Preserve the evidence in its private brief.
export function prerequisiteEvidence(map: Planning, question: Question) {
  return list("Based on", map.decisions.filter(d => question.blockedBy.includes(d.id))
    .map(d => [record(d), ...d.citations].join(" · ")));
}

export function constraints(map: Planning, question: Question) {
  return map.decisions.filter(d => d.kind !== "answer" && question.blockedBy.includes(d.id))
    .map(record).join("\n");
}

export function pauseMessage(question: Question, progress: string) {
  const next = question.kind === "research" ? "Reply with a source or an explicit assumption when you're ready."
    : "Reply when you're ready to continue.";
  return ["Progress saved. This question is still open.\n\n**" + question.title + "**", progress, next].join("\n\n");
}

export function overview(map: Planning) {
  if (!map.revision) {
    const last = map.conversation.at(-1);
    return [last?.role === "assistant" ? last.text : "Use /resume to continue planning.",
      "No saved map. Use /back to return to the interview."].join("\n\n");
  }
  const open = frontier(map);
  const active = map.questions.find(q => q.id === map.active);
  const reason = active && waitingFor(map, active);
  const names = new Map(map.questions.map(q => [q.id, q.title]));
  const unresolved = new Set(map.questions.map(q => q.id));
  for (const d of map.decisions) unresolved.delete(d.id);
  const waiting = map.questions.filter(q => q !== active && unresolved.has(q.id) && !open.includes(q));
  function blocker(q: Question) {
    const needed = q.blockedBy.filter(id => unresolved.has(id)).map(id => names.get(id));
    return waitingFor(map, q) || "needs " + (needed.join(", ") || "a review of new questions");
  }
  const history = (kind: Decision["kind"]) => map.decisions.filter(d => d.kind === kind)
    .map(d => d.researchRef ? record(d) + " · `/research " + d.id + "`" : record(d));
  return [
    "## Destination\n" + map.destination,
    map.notes && "## Notes\n" + map.notes,
    list("## Decisions so far", history("answer")),
    list("## Assumptions", history("assumption")),
    active && "## Current question\n" + describe(active),
    reason && (map.paused ? reason : reason + " Use /resume to check again."),
    active && map.paused && pauseMessage(active, map.conversation.at(-1)!.text),
    list("## Ready", open.filter(q => q !== active && q.kind !== "research").map(describe)),
    list("## Research", open.filter(q => q.kind === "research").map(describe)),
    list("## Waiting", waiting.map(q => describe(q) + " · " + blocker(q))),
    list("## Not yet specified", map.fog),
    list("## Out of scope", history("exclude")),
  ].filter(Boolean).join("\n\n");
}

function changes(map: Planning, next: Planning) {
  function withDependencies(q: Question, chart: Planning) {
    return describe(q) + (q.blockedBy.length ? " · needs " +
      q.blockedBy.map(id => chart.questions.find(other => other.id === id)!.title).join(", ") : "");
  }
  const questions = [];
  for (const q of next.questions) {
    const old = map.questions.find(other => other.id === q.id);
    if (!old) questions.push("Add " + withDependencies(q, next));
    else if (!sameQuestion(old, q)) questions.push(withDependencies(old, map) + " → " + withDependencies(q, next));
  }
  return [
    map.destination !== next.destination && "Destination · " + map.destination + " → " + next.destination,
    map.notes !== next.notes && "Notes · " + (map.notes || "none") + " → " + (next.notes || "none"),
    list("## Question changes", questions),
    list("## Reopen these decisions", map.decisions.filter(d => !next.decisions.some(s => s.id === d.id)).map(record)),
    list("## Not yet specified", next.fog.filter(item => !map.fog.includes(item))),
    list("## Removed from unresolved topics", map.fog.filter(item => !next.fog.includes(item))),
  ].filter(Boolean).join("\n\n");
}

export function decisionEffect(decision: Decision) {
  return decision.kind === "exclude" ? "Saving excludes this question. Revisiting it requires a new effort."
    : "Saving closes this question. Ask to save progress instead to keep it open.";
}

export function mapEffects(next: Planning, title = (name: string) => name) {
  const ready = frontier(next);
  const complete = !next.fog.length && next.decisions.length === next.questions.length;
  const nextQuestion = ready.find(q => q.kind !== "research");
  return [next.reassess && (next.decisions.length === next.questions.length
    ? "Saving checks whether the remaining topics are already settled."
    : "Saving pauses other questions for replanning."),
    ready.some(q => q.kind === "research") && "Saving can start research on the project and approved sources.",
    nextQuestion?.kind.startsWith("prototype-") && "Saving can prepare a private prototype for “" + title(nextQuestion.title) + "”.",
    complete && "Saving sends these decisions to the spec writer. You’ll review tests before approving a build."].filter(Boolean).join("\n\n");
}

export function preview(map: Planning, proposal: Proposal) {
  const next = accept(map, proposal);
  let detail;
  if (proposal.type === "chart") detail = [proposal.chart.text, map.revision ? changes(map, next) : overview(next)];
  else {
    const question = map.questions.find(q => q.id === proposal.decision.id)!;
    detail = [question.question, record(proposal.decision), showNotes(proposal.decision.notes ?? []),
      decisionEffect(proposal.decision), constraints(map, question), list("Not yet specified", proposal.followUp)];
  }
  return [...detail, mapEffects(next)].filter(Boolean).join("\n\n");
}
