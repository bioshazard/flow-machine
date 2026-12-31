import { activityLabel } from "../../application/build-status.ts";
import { decisionEffect, mapEffects } from "../../application/mapping.ts";
import { accept, type Planning, type Proposal } from "../../domain/planning.ts";

const title = (text: string) => activityLabel(text, 88);
const count = (n: number, noun: string) => n + " " + noun + (n === 1 ? "" : "s");

function excerpt(body: string) {
  const prose = Bun.markdown.render(body, {
    heading: () => null, code: () => null, html: () => null, image: () => null,
    paragraph: text => text.replace(/\s+/g, " ") + "\n", listItem: text => text + " ",
  });
  return activityLabel(prose.trim().split("\n", 1)[0], 280);
}

function examples(items: string[]) {
  return items.slice(0, 2).map(title).join(", ") + (items.length > 2 ? ", …" : "");
}

export function draftSummary(map: Planning, proposal: Proposal): string {
  const next = accept(map, proposal);
  const effects = mapEffects(next, title);
  if (proposal.type === "decision") {
    const { decision, followUp } = proposal;
    const label = { answer: "Decision", assumption: "Unverified assumption", exclude: "Exclude" }[decision.kind];
    const notes = decision.notes?.length;
    return ["## " + label + " · " + title(decision.title), excerpt(decision.text),
      notes && count(notes, "proposed note"),
      followUp.length && count(followUp.length, "follow-up") + " · " + examples(followUp),
      decisionEffect(decision), effects].filter(Boolean).join("\n\n");
  }

  const reopened = map.decisions.filter(d => !next.decisions.some(saved => saved.id === d.id));
  const stats = [count(next.questions.length - next.decisions.length, "open question"),
    next.fog.length && count(next.fog.length, "unresolved topic")].filter(Boolean).join(" · ");
  return [map.revision ? "## Decision map changes" : "## Decision map",
    (!map.revision || map.destination !== next.destination) && title(next.destination),
    excerpt(proposal.chart.text), stats,
    reopened.length && "Saving reopens " + count(reopened.length, "decision") + " · " + examples(reopened.map(d => d.title)),
    effects].filter(Boolean).join("\n\n");
}
