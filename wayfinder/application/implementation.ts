import type { BuildApproval } from "../domain/contracts.ts";
import { correctionCriteria, frontier } from "../domain/delivery.ts";
import { CommandFailure, MergeRequired, ReworkRequired, type Candidate, type Ports, type State, type Ticket } from "./ports.ts";
import { decisionReader, implementationEvidence } from "./evidence.ts";
import { checkSource, reviewSpec } from "./handoff.ts";
import { assess } from "./review.ts";
import { requireOpenTicket, saveCheckpoint } from "./tickets.ts";
import { runStep } from "./step.ts";
import { runWorker, WorkerQuestion } from "./worker.ts";

function continuesInterview(s: State) {
  return s.route === "small" && !s.fix;
}

export function recoveryParent(s: State) {
  if (!s.base || !s.recoveredHead || s.head !== s.recoveredHead || s.integrated.at(-1)?.commit !== s.head) {
    throw new Error("The recovered change no longer matches the proposal.");
  }
  return s.integrated.at(-2)?.commit ?? s.documentation ?? s.base;
}

// Combined tickets land as linear commits. Their worker snapshots are
// separate children of earlier commits and may be pruned after the copy.
export async function verifyRecovery(git: Pick<Ports["git"], "verifyChild">, s: State) {
  recoveryParent(s);
  let parent = s.documentation ?? s.base!;
  if (parent !== s.base) await git.verifyChild(s.base!, parent);
  for (const { commit, worker } of s.integrated) {
    if (worker) await git.verifyChild(worker.base, worker.commit);
    await git.verifyChild(parent, commit);
    parent = commit;
  }
}

// A repair request is not evidence that an edit landed. Resume by checking
// the original commit again, unless there's actual work to reconcile first.
export function canRecheckRepair(s: State) {
  return (s.phase === "blocked" || s.phase === "working") && s.approved?.build === true &&
    s.approved.revision === s.revision && !!s.head && s.repair?.head === s.head && !!s.fix &&
    !s.intent && !s.prepared?.length && !s.repaired && !s.decision && !s.unresolved;
}

// The terminal integrate-and-verify ticket runs through the host's full
// check on the branch. Only edit tickets need their own commits.
export function editsLanded(s: State) {
  return s.tickets?.every(t => t.verification === "integrate" || s.integrated.some(item => item.id === t.id));
}

export function canResumeVerification(s: State) {
  return (s.phase === "working" || s.phase === "blocked") && !!s.head && s.approved?.build === true &&
    s.approved.revision === s.revision && !s.intent && !s.prepared?.length && !s.decision && !s.unresolved && !s.reviewBlock &&
    editsLanded(s) &&
    (!s.fix || canRecheckRepair(s));
}

export function implementation(ports: Ports, initial: State) {
  const { git, signal, invoke } = ports;
  // Workers may outlive one XState step, never the SDK session for this turn.
  const running = new Map<string, Promise<string | { unchanged: string } | void>>();
  const prepared = [...(initial.prepared ?? [])];
  const failures: string[] = [];
  const diagnostics: string[] = [];
  const questions = new Map<string, string>();
  let latest = initial;
  let requested: { head: string; revision: string; result: ReturnType<typeof assess> } | undefined;

  function interrupted(id: string, error: unknown) {
    if (error instanceof WorkerQuestion) {
      questions.set(id, error.message);
      return;
    }
    const title = latest.fix?.title ?? latest.tickets?.find(t => t.id === id)?.title;
    const prefix = title && (latest.fix || (latest.tickets?.length ?? 0) > 1) ? title + " · " : "";
    if (error instanceof CommandFailure && error.summary) {
      failures.push(prefix + error.summary);
      diagnostics.push(prefix + error.message);
    } else failures.push(prefix + (error instanceof Error ? error.message : String(error)));
  }

  // A sibling can finish while another commit is advancing. Every checkpoint
  // must include its result without replacing the current integration intent.
  function save(state: State, history?: string | null) {
    signal.throwIfAborted();
    const { prepared: _, ...rest } = state;
    const snapshot = prepared.length ? { ...rest, prepared: [...prepared] } : rest;
    saveCheckpoint(ports, snapshot, latest, history);
    latest = snapshot;
    return snapshot;
  }

  async function prepare(ticket: Ticket, parent: string, s: State, approved: BuildApproval,
    merge?: { original: Candidate; problem: MergeRequired }) {
    const verification = ticket.verification;
    if (verification === "integrate") throw new Error("The combined check belongs to the host.");
    const review = s.fix && !s.repair ? s.reviews?.at(-1) : undefined;
    if (s.fix && (s.repair?.head ?? review?.head) !== parent) throw new Error("Correction needs the reviewed commit.");
    const correction = review && (correctionCriteria(review).required.length ? "required" : "advisory");
    const small = continuesInterview(s) && !merge;
    let unchanged: string | undefined;
    async function edit(cwd: string, snapshot?: () => Promise<string>) {
      // A partial ticket cannot speak for its siblings. The machine reviews
      // their combined commit when no one worker has the complete change.
      const complete = !verification && !s.fix && !merge && s.integrated.length + 1 === s.tickets!.length;
      let asked = false;
      const reviewChange = complete && snapshot ? async () => {
        if (asked) throw new Error("Review already requested.");
        asked = true;
        signal.throwIfAborted();
        const head = await snapshot();
        const integrated = [...s.integrated, { id: ticket.id, commit: head }];
        const result = assess({ ...s, head, integrated }, ports, approved);
        requested = { head, revision: approved.revision, result };
        // An executor must never be able to mutate the authoritative findings.
        return structuredClone((await result).report);
      } : undefined;
      if (!s.fix) checkSource(ports, s);
      const result = await invoke({ slot: "implement", ticket, parent, spec: s.fix ? reviewSpec(s) : s.spec!, approved, ...implementationEvidence(s),
        ...((s.fix || merge) && { tickets: s.tickets }),
        ...(merge && { recovery: { kind: "merge", diagnostic: merge.problem.message,
          base: merge.original.parent, candidate: merge.original.candidate } }),
        ...(s.repair && { recovery: { kind: "check", diagnostic: s.repair.diagnostic } }),
        ...(correction && { correction }),
        ...(small && { conversation: s.conversation }),
        ...(s.clarifications && { clarifications: s.clarifications }) }, {
        cwd, reviewChange, readDecision: decisionReader(s, ports.objects),
        ...(small && { planning: { history: ports.planningHistory(), resumeFrom: s.resumeFrom } }),
      });
      if (result.kind === "question") throw new WorkerQuestion(result.text);
      if (result.kind === "blocked") throw new Error(result.text);
      if (result.kind === "unchanged") {
        if (correction !== "advisory" || !result.text.trim()) {
          throw new Error("Only advisory changes can be declined with an explanation.");
        }
        unchanged = result.text.trim();
      }
    }
    if (merge) return git.resolve(parent, merge.problem.tree, ticket.title, edit, signal, verification);
    const candidate = await git.prepare(parent, ticket.title, async (cwd, snapshot) => {
      await edit(cwd, snapshot);
      if (unchanged) return []; // Discard any scratch edits and keep the reviewed commit.
    }, signal, verification);
    if (unchanged) {
      if (candidate !== parent || await git.head() !== parent) throw new Error("Reviewed commit changed during correction.");
      return { unchanged };
    }
    prepared.push({ id: ticket.id, parent, candidate });
    save(latest, small ? null : undefined);
    return candidate;
  }

  async function combine(work: Candidate, parent: string, s: State, approved: BuildApproval) {
    const ticket = s.tickets!.find(t => t.id === work.id)!;
    const verification = ticket.verification;
    if (verification === "integrate") throw new Error("Cannot combine a verification ticket.");
    try {
      return await runStep(ports, "combine", () => git.combine(work.parent, work.candidate, parent, signal, verification),
        "Combining " + work.id + " against the latest integration commit");
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof MergeRequired)) {
        if (error instanceof ReworkRequired) prepared.shift();
        throw error;
      }
      if (questions.size || failures.length) throw error;
      if (ports.build?.pausing) return; // Resume can retry the merge from its pinned candidate.
      requireOpenTicket(ports.tickets, ticket);
      // Keep both sides pinned if resolution pauses or fails.
      return runWorker(ports, {
        slot: "implement", ticketId: ticket.id, title: ticket.title, parent, correction: false, recovery: "merge",
        ...(verification && { deferred: true }),
      }, () => prepare(structuredClone(ticket), parent, s, approved, { original: work, problem: error }));
    }
  }

  async function next(s: State, approved: BuildApproval) {
    const parent = s.head ?? s.base!;
    if (await git.head() !== s.head) throw new Error("Integration branch changed before implementation.");
    signal.throwIfAborted();
    const tickets = s.fix ? [s.fix] : frontier(s.tickets!, s.integrated);
    for (const ticket of tickets) {
      // A checked candidate keeps its slot until integration can unblock its dependents.
      if (ports.build?.pausing || questions.size || failures.length || running.size + prepared.length >= ports.implementationWorkers) break;
      if (running.has(ticket.id) || prepared.some(p => p.id === ticket.id)) continue;
      if (!s.fix) requireOpenTicket(ports.tickets, ticket);
      const work = structuredClone(ticket);
      const worker = runWorker(ports, {
        slot: "implement", ticketId: ticket.id, title: ticket.title, parent, correction: !!s.fix && !s.repair,
        ...(ticket.verification === "deferred" && { deferred: true }),
        ...(continuesInterview(s) && { continuesInterview: true }),
        ...(s.repair && { recovery: "check" }),
      }, () => prepare(work, parent, s, approved))
        .catch(error => interrupted(ticket.id, error)).finally(() => running.delete(ticket.id));
      running.set(ticket.id, worker);
    }
    if (!prepared.length && running.size) {
      const result = await Promise.race(running.values());
      // A correction always runs alone after all tickets have landed.
      if (result && typeof result !== "string") return result;
    }
    signal.throwIfAborted();
    const work = prepared[0];
    if (work && work.parent !== parent && !questions.size && !failures.length && !ports.build?.pausing) {
      try {
        const result = await combine(work, parent, s, approved);
        if (result !== undefined) {
          if (typeof result !== "string") throw new Error("Merge must produce a candidate.");
          prepared[0] = { id: work.id, candidate: result, parent, worker: { base: work.parent, commit: work.candidate } };
        }
      } catch (error) {
        interrupted(work.id, error);
      }
    }
    if (ports.build?.pausing) return { ...s, phase: "working" as const };
    if (questions.size || failures.length) return drain(s);
    const intent = prepared.shift();
    if (!intent) throw new Error("No unblocked assignment.");
    const { resumeFrom, ...built } = s;
    return save({ ...built, phase: "working", intent });
  }

  async function drain(s: State) {
    // A sibling may ask while integration or a merger is still running.
    // Report its question or failure before acknowledging a pause.
    await Promise.all(running.values());
    signal.throwIfAborted();
    if (questions.size) {
      const tickets = s.fix ? [s.fix] : frontier(s.tickets!, s.integrated);
      const [ticketId, text] = questions.entries().next().value!;
      const decision = questions.size === 1 ? { ticketId, question: text }
        : { question: tickets.filter(t => questions.has(t.id)).map(t => t.title + " · " + questions.get(t.id)).join("\n\n") };
      return save({ ...s, phase: "decision", decision, message: [decision.question, ...failures].join("\n\n"),
        ...(diagnostics.length && { diagnostics: diagnostics.join("\n\n") }) });
    }
    if (diagnostics.length) throw new CommandFailure(diagnostics.join("\n\n"), failures.join("\n"));
    if (failures.length) throw new Error(failures.join("\n"));
    return save({ ...s, phase: "working", message: "Build paused." });
  }

  return {
    save,
    drain,
    takeReview(s: State) {
      const pending = requested;
      // Consume failures too. A transient check retry must run the check anew.
      requested = undefined;
      if (pending && pending.head === s.head && pending.revision === s.revision) return pending.result;
    },
    async implement(s: State, approved: BuildApproval) {
      try { return await next(s, approved); }
      catch (error) {
        await Promise.all(running.values());
        throw error;
      }
    },
    async finish() {
      // Also drain on cancellation or a failure between Git and SQLite.
      await Promise.all(running.values());
      if (!latest.approved?.build) return;
      const keep = (latest.prepared ?? []).map(item => item.candidate);
      if (latest.intent) keep.push(latest.intent.candidate);
      await git.prune(keep);
    },
  };
}
