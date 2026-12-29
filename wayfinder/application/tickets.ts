import type { Planning } from "../domain/planning.ts";
import { notesFor } from "./documents.ts";
import { settledDecisions } from "./evidence.ts";
import type { Ports, State, Ticket, TicketKind, TicketRecord, TicketStore } from "./ports.ts";

function decisions(map: Planning): TicketRecord[] {
  const status = { exclude: "excluded", assumption: "assumed", answer: "resolved" } as const;
  const answers = new Map(map.decisions.map(d => [d.id, d]));
  return map.questions.map(({ id, title, question, blockedBy, kind }) => {
    const answer = answers.get(id);
    return {
      kind: "decision", id, title, body: question, dependsOn: blockedBy, method: kind,
      status: answer ? status[answer.kind] : "open",
      ...(answer && { answer: answer.text, citations: answer.citations }),
      ...(answer?.researchRef && { researchRef: answer.researchRef }),
    };
  });
}

export function requireOpenTicket(store: TicketStore, approved: Ticket) {
  const saved = store.read("delivery", approved.id);
  if (saved?.kind !== "delivery" || saved.status !== "open" || saved.id !== approved.id ||
      saved.title !== approved.title || saved.body !== approved.body || saved.verification !== approved.verification ||
      JSON.stringify(saved.dependsOn) !== JSON.stringify(approved.dependsOn)) {
    throw new Error("Ticket " + approved.id + " no longer matches the approved plan. Restore it before resuming.");
  }
}

function deliveries(store: Pick<TicketStore, "reference">, state: State) {
  const commits = new Map(state.integrated.map(work => [work.id, work.commit]));
  return state.tickets!.map(ticket => {
    // The final check covers the actual delivered head, including repairs.
    // It never gets an empty implementation commit of its own.
    const delivered = ticket.verification === "integrate" && state.phase === "delivered";
    const commit = delivered ? state.head : commits.get(ticket.id);
    const status = !commit ? "open" : state.phase === "delivered" ? "resolved" : "integrated";
    return { kind: "delivery", ...ticket, reference: store.reference(state.revision!, ticket),
      status, ...(commit && { commit }) } as const;
  });
}

// A release upgrade must not silently overwrite a tracker edit with older
// checkpoint contents. References still belong to the original effort.
export function planRecords(store: Pick<TicketStore, "reference">, state: State) {
  return [...(state.map ? decisions(state.map) : []), ...deliveries(store, state)];
}

function assignmentContext(state: State) {
  const notes = notesFor(state);
  // Carry the merged terms once, without superseded definitions from individual answers.
  const decisions = settledDecisions(state).map(({ notes, ...decision }) => decision);
  if (notes.length || decisions.length) {
    return { ...(notes.length && { notes }), ...(decisions.length && { decisions }) };
  }
}

// Keep the last accepted tickets while a replacement is drafted. An
// interrupted discussion can restore the same plan without a new approval.
export function saveCheckpoint(ports: Pick<Ports, "tickets" | "save" | "onStep">, state: State, previous?: State, history?: string | null) {
  const port = ports.tickets;
  const map = state.map?.revision ? state.map : undefined;
  // Only an accepted map edit gets its own activity. Research settles tickets
  // within that revision and already has a visible worker.
  const revised = map && map.revision !== previous?.map?.revision;
  const changedMap = map && (revised || map.decisions.length !== previous?.map?.decisions.length);
  const publishSpec = (state.phase === "slicing" && previous?.phase === "testing") ||
    (!previous && state.phase === "approval" && state.route === "wayfinder" && !!state.spec);
  const saved = previous?.approved ?? (previous?.pendingPlan?.phase === "planned" && { revision: previous.pendingPlan.id, build: false });
  const approved = state.approved?.revision === state.revision && state.approved;
  const changedPlan = approved && (!saved || saved.revision !== state.revision || saved.build !== approved.build);
  const changedStatus = approved && (state.integrated.length !== previous?.integrated.length ||
    (state.phase === "delivered" && previous?.phase !== "delivered"));
  if (!changedMap && !publishSpec && !changedPlan && !changedStatus) return ports.save(state, history);
  // Report publication only after the tracker and checkpoint commit together.
  // Integration and review already account for ticket status changes.
  const step = changedPlan ? "savePlan" : publishSpec ? "saveSpec" : revised ? "saveMap" : undefined;
  const finish = step && ports.onStep?.(step);
  let committed = false;
  try {
    port.transaction(write);
    committed = true;
  } finally {
    finish?.(committed ? "completed" : "failed");
  }
  function write() {
    function reconcile(kind: TicketKind, next: TicketRecord[], prior?: TicketRecord[]) {
      // Only a replacement plan needs to discover retired IDs. Otherwise
      // compare checkpoints to leave unrelated tracker changes alone.
      const before = prior ?? port.list().filter(t => t.kind === kind);
      const remaining = new Map(before.map(t => [t.id, t]));
      for (const ticket of next) {
        const old = remaining.get(ticket.id);
        if (!old) port.create(ticket);
        else if (JSON.stringify(old) !== JSON.stringify(ticket)) port.update(ticket);
        remaining.delete(ticket.id);
      }
      for (const id of remaining.keys()) port.delete(kind, id);
    }
    if (changedMap) reconcile("decision", decisions(map), previous?.map && decisions(previous.map));
    if (publishSpec) port.saveSpec(state.spec!);
    if (changedPlan || changedStatus) {
      const next = deliveries(port, state);
      if (changedPlan) {
        // A new spec can be under discussion while an older plan is still actionable.
        // Prototype checkouts and their read grants belong to the originating effort.
        // An independent assignment cannot carry a recovered build's head or clarifications.
        const handoff = (state.route === "spec" || state.route === "wayfinder") &&
          !approved.build && !state.source && !state.decision && !state.recoveredHead && !state.evidence?.length;
        const ready = handoff ? next.filter(t => t.status === "open" && !t.verification && !t.dependsOn.length).map(t => t.reference) : [];
        const context = ready.length ? assignmentContext(state) : undefined;
        port.savePlan({ spec: state.spec!, revision: approved.revision, base: state.base!, ...(context && { context }) }, ready);
      }
      reconcile("delivery", next, saved && previous?.tickets ? deliveries(port, previous) : undefined);
    }
    ports.save(state, history);
  }
}
