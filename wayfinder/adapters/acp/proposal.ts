import type { State } from "../../application/ports.ts";
import { deferredSummary, scope, testingSummary, verificationLabel } from "../../domain/delivery.ts";

// The full Markdown remains available verbatim. Only the ACP overview uses this excerpt.
export function previewBody(body: string): string {
  const omit = () => null;
  const prose = Bun.markdown.render(body, {
    heading: omit, code: omit, list: omit, table: omit, html: omit, image: omit,
    paragraph: text => text.replace(/^what to build:\s*/i, "").replace(/\s+/g, " ").trim() + "\n",
  });
  const first = prose.trim().split("\n", 1)[0] ?? "";
  if (first.length <= 300) return first;
  return first.slice(0, 299).replace(/\s+\S*$|[\uD800-\uDBFF]$/, "") + "…";
}

// Keep explicit exclusions from the spec template next to the breakdown.
// These headings affect display only. The revision still covers every section.
function previewSpec(body: string): string {
  if (body.length <= 500) return body;
  const sections = body.split(/(?=^#{1,3} +)/m);
  const exclusions = sections.filter(section => /^#{1,3} +out of scope\s*$/im.test(section));
  const intro = previewBody(body);
  return [intro, ...exclusions.map(section => section.trim())].filter(Boolean).join("\n\n");
}

type Proposal = State & Required<Pick<State, "revision" | "spec" | "tickets">>;

export function hasProposal(state: State): state is Proposal {
  return (state.phase === "approval" || state.phase === "planned") &&
    (state.route === "spec" || state.route === "wayfinder") && !!state.revision && !!state.spec && !!state.tickets?.length;
}

export function canSummarize(state: State): state is Proposal {
  return hasProposal(state) && !state.decision && !state.clarifications?.length;
}

export const proposalHint = "Read the full plan with `/proposal full`, the spec with `/proposal spec` or the first ticket with `/proposal 1`.";
export const approvalScope = "Approval covers the complete spec and all tickets.";

function ticketTitles(tickets: Proposal["tickets"], bold = false, integrated: State["integrated"] = []) {
  const numbers = new Map(tickets.map((t, i) => [t.id, i + 1]));
  const landed = new Set(integrated.map(t => t.id));
  return tickets.map((t, i) => {
    const blockers = t.dependsOn.filter(id => !landed.has(id)).map(id => numbers.get(id) ?? id);
    const title = bold ? "**" + t.title + "**" : t.title;
    const order = landed.has(t.id) ? "Integrated" : blockers.length ? "Blocked by " + blockers.join(", ")
      : t.verification === "deferred" ? "No explicit blockers" : "No blockers";
    return [`${i + 1}. ${title}`, verificationLabel(t), order].filter(Boolean).join(" · ");
  });
}

export function reviewSummary({ spec, tickets }: Proposal) {
  const items = ticketTitles(tickets, true).map((title, i) => {
    const text = previewBody(tickets[i].body) || `See \`/proposal ${i + 1}\` for details.`;
    return title + "  \n" + text;
  });
  return ["## " + spec.title, previewSpec(spec.body), "Tests · " + spec.testing.map(t => t.seam).join(", "),
    "## Proposed tickets", tickets.some(t => t.verification === "deferred") && deferredSummary,
    ...items, approvalScope].filter(Boolean).join("\n\n");
}

export function proposalView({ spec, tickets, integrated }: Proposal, part = "") {
  if (part === "full") return scope(spec, tickets, false);
  if (part === "spec") return ["## " + spec.title, spec.body, testingSummary(spec)].join("\n\n");
  const titles = ticketTitles(tickets, false, integrated);
  if (!part) return ["## " + spec.title, tickets.some(t => t.verification === "deferred") && deferredSummary,
    titles.join("\n"), "Tests · " + spec.testing.map(t => t.seam).join(", ")].filter(Boolean).join("\n\n");
  const i = Number(part) - 1;
  if (!/^[1-9]\d*$/.test(part) || !tickets[i]) return "No such ticket in this proposal. " + proposalHint;
  return titles[i] + "\n\n" + tickets[i].body;
}
