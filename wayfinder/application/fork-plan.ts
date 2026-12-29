import { validateSavedPlan } from "../domain/contracts.ts";
import { assignment, frontier } from "../domain/delivery.ts";
import { notesFor } from "./documents.ts";
import { validateCompletedMap } from "./fork-map.ts";
import { canRecheckRepair } from "./implementation.ts";
import { proposePlan } from "./machine.ts";
import type { Ports, State, Ticket } from "./ports.ts";

// Replay scheduling against the commit each worker actually started from.
// A parallel worker can predate its integration parent, but not its blockers.
function partialBuild(source: State, base: string, tickets: Ticket[]) {
  const { integrated, head, documentation, recoveredHead, clarifications } = source;
  if (!head || integrated.at(-1)?.commit !== head ||
      (recoveredHead !== undefined && !integrated.some(item => item.commit === recoveredHead)) ||
      !!notesFor(source).length !== (documentation !== undefined) ||
      (documentation !== undefined && !documentation.trim()) ||
      clarifications?.some(c => !c.question.trim() || !c.answer.trim())) {
    throw new Error("The saved build is missing its integration head, documents or agreed answers.");
  }
  const positions = new Map([[documentation ?? base, 0]]);
  const commits = new Set([base, documentation ?? base]);
  const done = new Set<string>();
  for (const [index, { id, commit, worker }] of integrated.entries()) {
    const start = worker ? positions.get(worker.base) : index;
    if (!commit.trim() || commits.has(commit) || done.has(id) ||
        (worker && (!worker.commit.trim() || worker.commit === commit || commits.has(worker.commit))) ||
        start === undefined || (worker && start >= index) ||
        !frontier(tickets, integrated.slice(0, start)).some(ticket => ticket.id === id)) {
      throw new Error("The integrated work does not match the approved tickets and their dependencies.");
    }
    done.add(id);
    commits.add(commit);
    if (worker) commits.add(worker.commit);
    positions.set(commit, index + 1);
  }
  if (!frontier(tickets, integrated).length) throw new Error("Copy a blocked Wayfinder build with edits remaining.");
  return { head, recoveredHead: head, integrated, ...(documentation && { documentation }),
    ...(clarifications?.length && { clarifications }) };
}

// Never transfer permission, unfinished edits or a prior verification result.
export function forkPlan(source: State, base: string, ports: Pick<Ports, "revision" | "check" | "prepare" | "quickCheck">): State {
  const { route, agreement, spec, tickets, conversation, sourceFindings, map, head, documentation } = source;
  const partial = route === "wayfinder" && source.integrated.length > 0;
  if (source.approved?.build !== true || !source.revision || source.approved.revision !== source.revision ||
      source.source || source.prototype || source.evidence?.length || source.pendingPlan || source.setup ||
      source.decision || (!partial && source.clarifications?.length) || source.corrected || source.repaired || source.intent ||
      source.prepared?.length || source.reviews?.length || source.unresolved || source.reviewBlock ||
      source.checks !== undefined) {
    throw new Error("Copy an approved build without pending edits, decisions, prototypes or review results.");
  }
  if (!base || source.base !== base) throw new Error("The project changed. Open the original starting commit to copy this plan.");
  // Discard delivery messages, including raw check output, after the last scope request.
  const last = conversation.findLastIndex(m => m.role === "user");
  if (last < 0 || !agreement?.trim() || !spec?.testing.length || !tickets?.length) {
    throw new Error("The saved assignment is incomplete.");
  }
  const proposal: State = {
    phase: "new", route, agreement, base, integrated: [], message: "",
    conversation: conversation.slice(0, last + 1), ...(sourceFindings && { sourceFindings }),
  };
  if (route === "wayfinder") {
    if (source.phase !== "blocked" || !map ||
        source.fix || source.repair || source.testingId || source.previous || source.change || source.resumeFrom !== undefined) {
      throw new Error("Copy a blocked Wayfinder plan without pending edits or corrections.");
    }
    validateCompletedMap(map, agreement);
    validateSavedPlan(spec, tickets);
    if (!partial) {
      // With no edits, replay the notes after approval. A no-op document
      // write records the base without creating a branch.
      const documentsOnly = documentation === undefined ? head === undefined :
        notesFor(source).length && (documentation === base ? head === undefined : !!head && documentation === head);
      if (!documentsOnly || source.recoveredHead) throw new Error("The saved documents do not match the delivery head.");
    }
    return proposePlan(ports, structuredClone({
      ...proposal, map, spec, tickets, ...(source.notes && { notes: source.notes }),
      ...(partial && partialBuild(source, base, tickets)),
    }));
  }

  const [change] = source.integrated;
  const notes = notesFor(source);
  const recover = source.head && source.integrated.length === 1 && change.commit === source.head &&
    change.id === route && !change.worker && !!notes.length === !!source.documentation &&
    (source.phase === "working" || source.phase === "blocked") &&
    (canRecheckRepair(source) || (!source.repair && !source.fix));
  const unstarted = source.phase === "blocked" && !source.head && !source.documentation &&
    !source.integrated.length && !source.fix && !source.repair;
  if ((!unstarted && !recover) || (route !== "small" && route !== "ticket") || map) {
    throw new Error("Copy a blocked direct plan or one integrated change awaiting verification.");
  }
  if (tickets.length !== 1) throw new Error("The saved assignment is incomplete.");
  const plan = assignment(route, agreement, spec.testing);
  const [ticket] = tickets;
  if (spec.title !== plan.spec.title || spec.body !== agreement || ticket.id !== route ||
      ticket.title !== plan.spec.title || ticket.body !== agreement || ticket.dependsOn.length) {
    throw new Error("The saved ticket does not match the agreement.");
  }
  return proposePlan(ports, structuredClone({
    ...proposal, ...plan, ...(notes.length && { notes }),
    ...(recover && { recoveredHead: source.head, head: source.head, integrated: [change],
      ...(source.documentation && { documentation: source.documentation }) }),
  }));
}
