import { frontier } from "../domain/delivery.ts";
import type { State, Step, Worker } from "./ports.ts";

export function activityLabel(text: string, limit: number) {
  const chars = Array.from(text.trim().replace(/\s+/g, " "));
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : chars.join("");
}

const title = (text: string) => "“" + activityLabel(text, 88) + "”";

// Only a live run can supply this view. A saved "working" checkpoint alone
// cannot tell us whether any workers are still running.
export function buildStatus(state: State, workers: Iterable<Worker> = [], steps: Iterable<Step> = []) {
  const lines = ["Build running."];
  const edits = state.tickets?.filter(t => t.verification !== "integrate") ?? [];
  const landed = new Set(state.integrated.map(i => i.id));
  const integrated = edits.filter(t => landed.has(t.id));
  if (edits.length) {
    const kind = edits.length === state.tickets?.length ? "ticket" : "edit ticket";
    lines.push(`${integrated.length} of ${edits.length} ${kind}${edits.length === 1 ? "" : "s"} integrated.`);
    const deferred = integrated.filter(t => t.verification === "deferred").length;
    if (deferred) lines.push(`${deferred} landed with checks deferred.`);
  }

  for (const step of steps) {
    if (step === "document") lines.push("Preparing project documents.");
    if (step === "check") lines.push("Running the full project check.");
    if (step === "combine" || step === "integrate") {
      const id = step === "combine" ? state.prepared?.[0]?.id : state.intent?.id;
      const ticket = edits.find(t => t.id === id) ?? state.fix;
      lines.push(ticket ? "Integrating " + title(ticket.title) + "." : "Updating the integration branch.");
    }
  }

  for (const worker of workers) {
    if (worker.slot === "implement") {
      const verb = worker.recovery === "merge" ? "Merging" : "Working on";
      lines.push(verb + " " + title(worker.title) + ".");
    }
    if (worker.slot === "specReview") lines.push("Reviewing against the spec.");
    if (worker.slot === "standardsReview") lines.push("Checking project standards.");
  }
  lines.push(state.phase === "decision" && state.decision ? state.decision.question : "No decision needed right now.");
  return lines.join(" ");
}

// Give discussion a snapshot of the work, without copying the ticket bodies,
// worker conversations or results from a previous check into a new turn.
export function buildDiscussionContext(state: State, workers: Iterable<Worker> = [], steps: Iterable<Step> = []) {
  const active = [...workers];
  const tickets = state.tickets ?? [];
  const byId = new Map(tickets.map(t => [t.id, t]));
  if (state.fix) byId.set(state.fix.id, state.fix);
  const landed = new Set(state.integrated.map(t => t.id));
  const prepared = new Set(state.prepared?.map(t => t.id));
  if (state.intent?.id) prepared.add(state.intent.id);
  const busy = new Set(active.flatMap(w => w.slot === "implement" ? [w.ticketId] : []));
  const unstarted = (id: string) => !busy.has(id) && !prepared.has(id);
  const name = (id: string) => title(byId.get(id)?.title ?? "Unknown ticket");
  const ready = frontier(tickets, state.integrated).filter(t => unstarted(t.id));
  const recent = state.integrated.filter(t => byId.has(t.id)).slice(-3);
  const waiting = tickets.filter(t => t.verification !== "integrate" && !landed.has(t.id) &&
    unstarted(t.id) && t.dependsOn.some(id => !landed.has(id)));

  const lines = [activityLabel(buildStatus(state, active, steps), 900)];
  if (state.spec) lines.push("Goal · " + title(state.spec.title));
  if (recent.length) lines.push("Latest integrated · " + recent.map(t => name(t.id)).join(", "));
  if (prepared.size) lines.push("Prepared, pending integration · " + [...prepared].slice(0, 4).map(name).join(", "));
  if (ready.length) lines.push("Ready (" + ready.length + ") · " + ready.slice(0, 3).map(t => name(t.id)).join(", "));
  for (const ticket of waiting.slice(0, 3)) {
    const missing = ticket.dependsOn.filter(id => !landed.has(id));
    lines.push(name(ticket.id) + " waits for " + missing.slice(0, 2).map(name).join(", ") +
      (missing.length > 2 ? " and " + (missing.length - 2) + " more" : "") + " to land.");
  }
  if (tickets.some(t => t.verification === "deferred")) {
    lines.push("Deferred batches run after ordinary tickets and may land without individual checks.");
  }
  lines.push("Ticket lists are partial. Delivery requires a full check on the combined change and review.");
  return lines.join("\n");
}
