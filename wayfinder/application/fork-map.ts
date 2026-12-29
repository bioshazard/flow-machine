import { validateChart, type Planning } from "../domain/planning.ts";
import { notesFor } from "./documents.ts";
import { mapAgreement } from "./mapping.ts";
import type { State } from "./ports.ts";

// Before the first map draft the interview and survey are separate public
// conversations. Neither needs the old executor's transcript or cursor.
export function forkInterview(source: State): State | undefined {
  const { phase, route, map, conversation, notes, sourceFindings } = source;
  if (phase !== "question" && (phase !== "mapping" || map?.revision !== 0)) return;
  if (source.setup || source.prototype || source.evidence?.length || source.source || source.agreement ||
      source.previous || source.pendingPlan || source.spec || source.tickets || source.testingId || source.revision ||
      source.approved || source.base || source.intent || source.head || source.integrated.length) {
    throw new Error("Copy an open interview before prototypes, proposals or delivery.");
  }
  const last = conversation.at(-1);
  if (phase === "question" && (map || route)) throw new Error("Copy an interview before starting a map.");
  if (map && (route !== "wayfinder" || !map.destination.trim() ||
      map.serial !== 0 || map.pending || map.active || map.reassess || map.paused || map.scenario || map.withoutDemo ||
      map.questions.length || map.decisions.length || map.fog.length || map.waiting?.length || map.drafts?.length ||
      last?.role !== "user" || map.conversation[0]?.role !== "user" || map.conversation[0].text !== last.text)) {
    throw new Error("Copy an interview before drafting the first map.");
  }
  // An inspection such as /map can replace state.message while the question stays open.
  const question = map ? map.conversation.at(-1) : last;
  if (question?.role !== "assistant" || !question.text.trim() || !conversation.some(m => m.role === "user")) {
    throw new Error("Copy an interview waiting for an answer.");
  }
  notesFor(source);
  return structuredClone({
    phase, conversation, message: question.text, integrated: [],
    ...(notes && { notes }), ...(sourceFindings && { sourceFindings }),
    ...(map && { route, map: { destination: map.destination, notes: map.notes, conversation: map.conversation,
      revision: 0, serial: 0, fog: [], questions: [], decisions: [] } }),
  });
}

function validateSavedMap(map: Planning) {
  if (!Number.isSafeInteger(map.revision) || map.revision < 1 || map.pending || map.active || map.conversation.length) {
    throw new Error("Copy a saved map between decisions.");
  }
  const { destination, fog, questions, decisions } = map;
  validateChart(map, { kind: "draft", text: "", destination, notes: map.notes, fog, questions, reopen: [] });
  const byId = new Map(questions.map(q => [q.id, q]));
  if (new Set(decisions.map(d => d.id)).size !== decisions.length || decisions.some(d => !byId.has(d.id))) {
    throw new Error("Each saved decision must belong to a distinct question on this map.");
  }
  return byId;
}

export function validateCompletedMap(map: Planning, agreement: string | undefined) {
  const byId = validateSavedMap(map);
  if (!map.destination.trim() || !map.questions.length || map.decisions.length !== map.questions.length ||
      map.fog.length || map.waiting?.length || map.drafts?.length || map.paused || map.reassess || map.scenario || map.withoutDemo) {
    throw new Error("Copy a completed map with all questions settled.");
  }
  for (const d of map.decisions) {
    const q = byId.get(d.id)!;
    const research = q.kind === "research" && d.kind === "answer";
    if (d.title !== q.title || !d.text.trim() || !["answer", "assumption", "exclude"].includes(d.kind) ||
        (d.kind === "assumption" && q.kind !== "research") || !Array.isArray(d.citations) ||
        (research ? !d.researchRef?.trim() || !d.citations.length || d.citations.some(c => !c.trim())
          : d.researchRef !== undefined || d.citations.length)) {
      throw new Error("A saved answer does not match its question or evidence.");
    }
  }
  if (agreement !== mapAgreement(map)) throw new Error("The saved agreement does not match the completed map.");
}

// Copy accepted planning records into a new process. Runtime history, approval
// IDs, prototype checkouts and in-progress research belong to the old one.
export function forkMap(source: State): State {
  const { map, conversation, notes, sourceFindings, agreement } = source;
  if ((source.phase !== "mapping" && source.phase !== "mapped") || source.route !== "wayfinder" || !map ||
      source.prototype || source.evidence?.length || source.approved || source.pendingPlan || source.integrated.length) {
    throw new Error("Copy a saved map between decisions, before prototypes or delivery.");
  }
  const { destination, fog, questions, decisions, revision, serial, waiting } = map;
  notesFor(source);
  if (source.phase === "mapped") {
    if (source.source || source.spec || source.tickets || source.testingId || source.revision || source.intent || source.head) {
      throw new Error("Copy a completed map before drafting or delivery.");
    }
    validateCompletedMap(map, agreement);
    return structuredClone({
      phase: "mapped", route: "wayfinder", conversation, integrated: [], agreement, map,
      ...(notes && { notes }), ...(sourceFindings && { sourceFindings }),
      message: "Copied completed map revision " + revision + ". Use /resume to draft the spec and propose tests.",
    });
  }
  validateSavedMap(map);
  return structuredClone({
    phase: "mapping", route: "wayfinder", conversation, integrated: [],
    ...(notes && { notes }), ...(sourceFindings && { sourceFindings }),
    map: { destination, notes: map.notes, fog, questions, decisions, revision, serial,
      ...(waiting && { waiting: waiting.filter(w => !w.interrupted) }), conversation: [], reassess: true },
    message: "Copied map revision " + revision + " and its saved decisions. Use /resume to review the research scope " +
      "before restarting. The planner can split oversized questions while preserving coverage and existing IDs.",
  });
}
