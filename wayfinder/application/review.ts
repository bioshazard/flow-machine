import type { BuildApproval } from "../domain/contracts.ts";
import { correctionCriteria, type Review } from "../domain/delivery.ts";
import { decisionReader, evidenceFor } from "./evidence.ts";
import { ReviewBlocked, type Ports, type State } from "./ports.ts";
import { runStep } from "./step.ts";
import { requireOpenTicket } from "./tickets.ts";
import { runWorker } from "./worker.ts";

type Reply = (s: State, phase: State["phase"], message: string) => State;

function delivered(s: State, reply: Reply, declined?: string) {
  const reason = declined ? "\n\nNo advisory changes made. " + declined : "";
  return reply(s, "delivered", "Checks passed and review is complete." + reason);
}

export function declined(s: State, reason: string, reply: Reply): State {
  const { fix, ...reviewed } = s;
  const prior = s.reviews!.at(-1)!;
  if (prior.revision === s.revision) return delivered(reviewed, reply, reason);
  // The code stayed put, but a new product answer needs its own spec check.
  return { ...reviewed, corrected: true, phase: "working",
    reviews: [...s.reviews!.slice(0, -1), { ...prior, declined: reason }] };
}

// A final implementation worker can request this same review on a frozen
// candidate. Only the machine may act on it, after that exact commit lands.
export async function assess(s: State, ports: Ports, approved: BuildApproval) {
  const { git, signal, invoke } = ports;
  const head = s.head!;
  const gate = s.tickets!.find(t => t.verification === "integrate");
  if (gate) requireOpenTicket(ports.tickets, gate);
  const inspected = await runStep(ports, "check", async () => {
    try { return await git.inspect(s.base!, head, signal); }
    catch (error) {
      if (error instanceof ReviewBlocked) return error;
      throw error;
    }
  }, "Checking the combined change");
  signal.throwIfAborted();
  if (inspected instanceof ReviewBlocked) throw inspected;
  const { diff, checks, standards, readReviewFile } = inspected;
  // A passing head says nothing about an earlier batch in isolation.
  const deferred = new Set(s.tickets!.filter(t => t.verification === "deferred").map(t => t.id));
  const change = {
    base: s.base!, head, diff,
    verifiedCommits: s.integrated.filter(item => !deferred.has(item.id)),
    ...(gate && { deferredCommits: s.integrated.filter(item => deferred.has(item.id)) }),
  };
  const prior = s.reviews?.at(-1);
  // Keep the original findings in scope even when a focused reviewer pauses for an answer.
  const original = s.corrected ? s.reviews!.findLast(r => !r.focus) : undefined;
  const focus = original && correctionCriteria(original).focus;
  if (focus && original.revision !== approved.revision) {
    focus.spec.push("Check the approved clarifications against the implementation.");
  }
  // A new product answer on the same commit cannot change its standards review.
  const rulesNeeded = prior?.head !== head && (!focus || focus.standards.length > 0);
  const specNeeded = !focus || focus.spec.length > 0;
  const focused = focus && { focused: true as const };

  // Both jobs must settle before the enclosing SDK session can close, even on failure.
  const [rules, requirements] = await Promise.allSettled([
    rulesNeeded ? runWorker(ports, { slot: "standardsReview", head, ...focused },
      () => invoke({ slot: "standardsReview", ...change, standards,
        ...(focus && { focus: focus.standards }) }, { readReviewFile })) : prior!.standards,
    specNeeded ? runWorker(ports, { slot: "specReview", head, ...focused },
      () => invoke({ slot: "specReview", ...change, spec: s.spec!, tickets: s.tickets!, checks, approved,
        ...(s.source && { standaloneTicket: true as const }),
        ...(focus && { focus: focus.spec }), ...(s.clarifications && { clarifications: s.clarifications }),
        ...evidenceFor(s) }, { readDecision: decisionReader(s, ports.objects), readReviewFile })) : prior!.spec,
  ]);
  signal.throwIfAborted();
  if (rules.status === "rejected") throw rules.reason;
  if (requirements.status === "rejected") throw requirements.reason;
  const report: Review = { head, revision: approved.revision, standards: rules.value, spec: requirements.value,
    ...(focus && { focus: {
      standards: rulesNeeded ? head : prior!.focus?.standards ?? prior!.head,
      spec: specNeeded ? head : prior!.focus?.spec ?? prior!.head,
    } }) };
  return { checks, report };
}

export async function review(s: State, ports: Ports, approved: BuildApproval, reply: Reply,
  pending?: ReturnType<typeof assess>): Promise<State> {
  const head = s.head!;
  if (await ports.git.head() !== head) throw new Error("Integration branch changed before review.");
  const { report, checks } = await (pending ?? assess(s, ports, approved));
  ports.signal.throwIfAborted();
  if (await ports.git.head() !== head) throw new Error("Integration branch changed during review.");
  const original = s.corrected ? s.reviews!.findLast(r => !r.focus) : undefined;
  const reviewed = { ...s, checks, reviews: [...(s.reviews ?? []), report] };
  const question = report.spec.question.trim();
  if (question) return { ...reviewed, phase: "decision", decision: { question }, message: question };
  const { required, advisory } = correctionCriteria(report);
  if (s.corrected && required.length) {
    return reply({ ...reviewed, unresolved: required }, "blocked", "Review still has open findings after correction.");
  }
  if (s.corrected || !(required.length || advisory.length)) return delivered(reviewed, reply, original?.declined);
  return { ...reviewed, phase: "working", fix: {
    id: "review-" + head, title: "Address review findings", body: [...required, ...advisory].join("\n\n"), dependsOn: [],
  } };
}
