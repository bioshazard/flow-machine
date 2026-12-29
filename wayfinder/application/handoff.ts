import { scope } from "../domain/delivery.ts";
import { showNotes } from "./documents.ts";
import type { Ports, State } from "./ports.ts";

export class TicketUnavailable extends Error {}

// A reference selects one saved assignment in this project. It conveys
// neither the originating effort's conversation nor its permission to run.
export function handoff(ports: Ports, reference: string, base: string) {
  const saved = ports.tickets.readAssignment(reference);
  if (!saved) throw new TicketUnavailable("This ticket is no longer available or the reference is incorrect. Check the source plan for a ready ticket.");
  if (saved.base !== base) throw new TicketUnavailable("The project changed since this ticket was planned. Review the source plan first.");
  if (saved.ticket.verification) throw new TicketUnavailable("This ticket needs the combined refactor. Build it in the source plan.");
  if (saved.ticket.dependsOn.length) throw new TicketUnavailable("This ticket needs earlier work. Build it in the source plan.");
  return {
    source: { reference, revision: saved.revision, ...(saved.context && { context: saved.context }) },
    spec: saved.spec, tickets: [saved.ticket], base, route: "ticket" as const,
  };
}

export function checkSource(ports: Ports, s: State, base = s.base!) {
  if (!s.source) return;
  const current = handoff(ports, s.source.reference, base);
  if (ports.revision([s.source, s.spec, s.tickets]) !== ports.revision([current.source, current.spec, current.tickets])) {
    throw new TicketUnavailable("The source ticket changed. Review the latest assignment in a new effort.");
  }
}

export function assignmentSummary(s: State) {
  const ticket = s.tickets![0];
  const { reference, context } = s.source!;
  const labels = { answer: "Agreed", assumption: "Assumed", exclude: "Excluded" };
  const decisions = context?.decisions?.filter(d => !d.researchRef).map(d =>
    "- " + [d.question, labels[d.kind], d.text, ...d.citations].join(" · "));
  return [
    "## " + ticket.title,
    "Source ticket `" + reference + "`",
    ticket.body,
    "Only this ticket will be built. Its parent spec provides context.",
    scope(s.spec!, [], true),
    ...(context?.notes?.length ? ["## Source notes for reference only", showNotes(context.notes)] : []),
    ...(decisions?.length ? ["## Source decisions", decisions.join("\n")] : []),
    ...(context?.decisions?.some(d => d.researchRef) ? ["Supporting research is available in `/research`."] : []),
  ].join("\n\n");
}

export function reviewSpec(s: State) {
  const spec = s.spec!;
  if (!s.source) return spec;
  const original = s.tickets![0];
  // During correction the incoming ticket describes the findings, so the
  // implementer also needs the assignment those findings are about.
  const assignment = [s.repair ? "Debug only this original ticket." : "Correct only the review findings for this original ticket.", original.title, original.body];
  const context = "Apply the parent spec only where relevant to this ticket. Other deliverables are outside this change.";
  return { ...spec, body: [...assignment, context, spec.body].join("\n\n") };
}
