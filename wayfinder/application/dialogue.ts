import { scope } from "../domain/delivery.ts";
import { assignmentSummary } from "./handoff.ts";
import { canResumeVerification } from "./implementation.ts";
import { buildDiscussionContext } from "./build-status.ts";
import type { Output } from "../domain/contracts.ts";
import type { BuildControl, DiscussBuild, Job, Message, Ports, State } from "./ports.ts";

// A live question gets no checkpoint writer. Only the previous exchange
// survives for follow-ups, and only for the lifetime of this build.
export function buildDialogue(read: () => State, control: BuildControl, capacity: number,
  invoke: (job: Extract<Job, { slot: "discuss" }>, signal: AbortSignal) => Promise<Output<"discuss">>) {
  const ended = new AbortController();
  let previous: Message[] = [];
  let pending: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const ask: DiscussBuild = async (text, workers, steps, caller) => {
    const signal = AbortSignal.any([caller, ended.signal]);
    signal.throwIfAborted();
    if (pending) throw new Error("Already discussing this build.");
    pending = Promise.withResolvers<void>();
    try {
      const context = [
        buildDiscussionContext(read(), workers, steps),
        "Parallel ticket limit: " + capacity + ". Prepared candidates keep their slots until integration.",
        control.pausing ? "Pause requested. Current work can finish." : "Use /pause to finish current work before pausing.",
        "Use /stop to interrupt workers and discard unfinished edits. Use /status for current progress.",
      ].join("\n");
      const request = { role: "user" as const, text };
      const result = await invoke({ slot: "discuss", situation: "live", context, conversation: [...previous, request] }, signal);
      signal.throwIfAborted();
      if (result.kind === "present") return;
      previous = [request, { role: "assistant", text: result.text }];
      return result.text;
    } finally {
      pending.resolve();
      pending = undefined;
    }
  };
  return {
    ask,
    async close() {
      ended.abort();
      await pending?.promise;
    },
  };
}

function nextAction(s: State) {
  if (s.phase === "interviewing") return "Resume the interrupted discussion before revising or approving the plan.";
  if (s.phase === "drafting" || s.phase === "mapped") return "Resume to prepare the spec and propose tests.";
  if (s.phase === "slicing") return "Tests agreed. Resume to draft tickets. No build is authorized.";
  if (s.phase === "decision") return "Answer the open question, then review the clarification before continuing.";
  if (s.decision) return "Review or replace the answer. Continuing requires explicit approval of this revision.";
  if (s.recoveredHead && (s.phase === "approval" || s.phase === "planned")) {
    if (s.route === "wayfinder") return "The integrated tickets are preserved. Continuing the remaining tickets on a new branch requires approval of this revision.";
    return "The change is already integrated locally. Continuing with verification requires explicit approval of this revision.";
  }
  if (s.reviewBlock) return "The full check passed. Automated review cannot cover this change. Inspect the local branch manually. Retrying this commit cannot help.";
  if (s.unresolved) return "The correction pass is exhausted. Inspect the open findings and plan follow-up work separately.";
  if (s.phase === "delivered") return "Inspect the local result and its reviews. Publishing and merging are separate decisions.";
  if (s.intent) return "Resume to reconcile the pending integration with the branch before doing more work.";
  if (canResumeVerification(s)) return "Offer to continue verification on this commit. Resume reruns the full check before any further edits.";
  return s.phase === "blocked" ? "Address the recorded blocker, then explicitly resume the approved work."
    : "The approved work is paused. Resume to continue from the saved checkpoint.";
}

export async function dialogue(ports: Ports, s: State, text: string, save: (s: State) => State,
  revision: (s: State) => string): Promise<State> {
  if (!text.trim()) throw new Error("Expected a question or reply.");
  const { discussion, ...current } = s;
  const request = { role: "user", text } as const;
  const review = s.reviews?.at(-1);
  const result = await ports.invoke({
    slot: "discuss",
    situation: s.decision ? "clarification" : s.unresolved || s.phase === "delivered" ? "review" : "progress",
    conversation: [...(discussion ?? []), request],
    context: JSON.stringify({
      phase: s.phase, next: nextAction(s), agreement: s.spec ? undefined : s.agreement,
      spec: s.spec, tickets: s.tickets, clarifications: s.clarifications,
      decision: s.decision, blocker: s.phase === "blocked" ? s.message : undefined, diagnostics: s.diagnostics ?? s.repair?.diagnostic,
      base: s.base, head: s.head, integrated: s.integrated, prepared: s.prepared, pendingIntegration: s.intent,
      correction: s.fix, unresolved: s.unresolved, quickCheck: ports.quickCheck, check: ports.check, review: review && { ...review, checks: s.checks },
    }),
  });
  // Keep side questions out of the revision digest and the next worker's input.
  if (result.kind === "explain") {
    return save({ ...current, discussion: [request, { role: "assistant", text: result.text }] });
  }
  if (result.kind === "present") return save(current);
  if (result.kind !== "answer" || !s.decision || !result.text.trim()) throw new Error("Expected a delivery clarification.");

  const { approved, ...draft } = current;
  const prior = s.clarifications ?? [];
  const agreed = s.phase === "decision" ? prior : prior.slice(0, -1);
  const clarifications = [...agreed, { question: s.decision.question, answer: result.text.trim() }];
  const message = [s.source ? assignmentSummary(s) : scope(s.spec!, s.tickets!, s.route === "ticket" || s.route === "small"),
    "## Clarifications", ...clarifications.flatMap(c => [c.question, c.answer]),
    "Approve to continue with this answer, or reply to replace it."].join("\n\n");
  return save({ ...draft, clarifications, phase: "approval", revision: revision({ ...draft, clarifications }), message });
}
