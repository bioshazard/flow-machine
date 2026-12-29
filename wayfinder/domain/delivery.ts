import type { Output, PrototypeEvidence, Spec, Ticket } from "./contracts.ts";

// Keep the approval and reconnect checks bound to the same executable arguments.
export function projectCommands({ check, prepare, quickCheck }: {
  check: string[]; prepare?: string[]; quickCheck?: string[];
}) {
  return prepare || quickCheck ? { check, ...(prepare && { prepare }), ...(quickCheck && { quickCheck }) } : check;
}

export type Review = {
  head: string;
  revision: string;
  // A focused pass may carry one result forward. Preserve each result's actual commit.
  focus?: { standards: string; spec: string };
  declined?: string;
  standards: Output<"standardsReview">;
  spec: Output<"specReview">;
};

// The implementer weighs judgment calls alongside any required fixes.
export function correctionCriteria({ standards, spec }: Review) {
  const rules = standards.findings.map(f => `Standards · ${f.standardPath} · ${f.ruleQuote} — ${f.detail}`);
  const gaps = spec.findings.map(f => `Spec · “${f.requirementQuote}” — ${f.detail}`);
  const advisory = standards.observations.map(text => "Standards · advisory · " + text);
  return {
    required: [...rules, ...gaps], advisory,
    focus: { standards: [...rules, ...advisory], spec: gaps },
  };
}

export function frontier(tickets: Ticket[], integrated: {id: string}[]) {
  const done = new Set(integrated.map(item => item.id));
  const pending = tickets.filter(t => !done.has(t.id));
  const mode = pending.some(t => !t.verification) ? undefined : "deferred";
  return pending.filter(t => t.verification === mode && t.dependsOn.every(id => done.has(id)));
}

// A single assignment needs no generated breakdown. Both reviews still
// check the exact scope the person saw when granting permission to build.
export function assignment(route: "ticket" | "small", agreement: string, testing: Spec["testing"]) {
  const title = route === "ticket" ? "Ready ticket" : "Small change";
  const spec = { title, body: agreement, testing };
  return { spec, tickets: [{ id: route, title, body: agreement, dependsOn: [] }] };
}

type Previous = { spec: Spec; tickets: Ticket[] };

function changes(previous: Previous, spec: Spec, tickets: Ticket[]) {
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
  const before = previous.spec;
  const unchanged = before.title === spec.title && before.body === spec.body;
  const summary = [unchanged ? "Scope unchanged." : "Scope revised."];
  if (testingSummary(before) !== testingSummary(spec)) summary.push("Testing revised.");
  const old = new Map(previous.tickets.map(t => [t.id, t]));
  for (const t of tickets) {
    const was = old.get(t.id);
    if (!was) summary.push("Added “" + t.title + "”.");
    else if (t.verification !== was.verification) {
      summary.push("Changed “" + t.title + "” · " + (verificationLabel(t) || "Checked individually") + ".");
    } else if (t.title !== was.title || t.body !== was.body || !same(t.dependsOn, was.dependsOn)) {
      summary.push("Changed “" + t.title + "”.");
    }
    old.delete(t.id);
  }
  for (const t of old.values()) summary.push("Removed “" + t.title + "”.");
  return summary.join(" ");
}

export function testingSummary(spec: Spec) {
  return ["## How we’ll test", ...spec.testing.map(({ seam, catches, misses }) =>
    `**${seam}**\n- Covers · ${catches}\n- Misses · ${misses}`)].join("\n\n");
}

export const deferredSummary = "Checked tickets run first. Deferred edits may land without passing checks. Review waits for the full project check to pass on the combined commit.";

export function verificationLabel(ticket: Pick<Ticket, "verification">) {
  if (ticket.verification === "deferred") return "Deferred checks · may land unverified";
  if (ticket.verification === "integrate") return "Integrate and verify · host runs the full check without edits";
  return "";
}

function breakdown(tickets: Ticket[]) {
  const labels = new Map(tickets.map((t, i) => [t.id, `ticket ${i + 1} (${t.title})`]));
  const summary = tickets.some(t => t.verification === "deferred") ? [deferredSummary] : [];
  return ["## Proposed tickets", ...summary, ...tickets.map((t, i) => {
    const number = `${i + 1}. `;
    const indent = " ".repeat(number.length);
    const blockers = t.dependsOn.map(id => labels.get(id) ?? id);
    return [
      number + "**" + t.title + "** · " + t.id + (t.verification ? " · " + verificationLabel(t) : ""),
      t.body.replace(/^(?=.)/gm, indent),
      indent + (blockers.length ? "Blocked by " + blockers.join(", ") : t.verification ? "No explicit blockers" : "No blockers"),
    ].join("\n\n");
  })].join("\n\n");
}

export function scope(spec: Spec, tickets: Ticket[], direct: boolean) {
  return [
    "## " + spec.title,
    spec.body,
    testingSummary(spec),
    ...(direct ? [] : [breakdown(tickets)]),
  ].join("\n\n");
}

export function proposal(spec: Spec, tickets: Ticket[],
  { direct, evidence = [], previous }: { direct: boolean; evidence?: PrototypeEvidence[]; previous?: Previous }) {
  return [
    ...(previous ? [changes(previous, spec, tickets), ""] : []),
    scope(spec, tickets, direct),
    ...evidence.map(e => "\nPrototype decision · " + e.verdict),
    "",
    direct ? "Does this test plan match what you want checked?"
      : tickets.length === 1 ? "Is this ticket the right size, or would you split it? Is anything blocking it?"
      : "Are the tickets the right size, or would you split or merge any? Are any dependencies missing or unnecessary?",
  ].join("\n");
}
