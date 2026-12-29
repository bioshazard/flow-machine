import { fromPromise, setup } from "xstate";
import { priorVerdicts, retainedEvidence } from "../domain/contracts.ts";
import { assignment, projectCommands, proposal, scope, testingSummary } from "../domain/delivery.ts";
import { mergeNotes } from "../domain/documents.ts";
import { pauseForBaseline } from "./baseline.ts";
import { noteContext, notesFor, prepareDocuments, withdrawNotes } from "./documents.ts";
import { dialogue } from "./dialogue.ts";
import { decisionReader, evidenceFor, readSettled, settledDecisions, withScouts } from "./evidence.ts";
import { assignmentSummary, checkSource, handoff, TicketUnavailable } from "./handoff.ts";
import { canRecheckRepair, editsLanded, implementation, recoveryParent } from "./implementation.ts";
import { planning } from "./planning.ts";
import { checkDemo, discussDemo, resumeDemo, startDemo, verifyDemo } from "./prototype.ts";
import { runStep } from "./step.ts";
import { declined, review } from "./review.ts";
import { CheckFailure, CheckInterrupted, CommandFailure, ReviewBlocked, type Command, type Ports, type Prototype, type State } from "./ports.ts";

function reply(s: State, phase: State["phase"], message: string): State {
  return { ...s, phase, message, conversation: [...s.conversation, { role: "assistant", text: message }] };
}

function draftingContext(s: State) {
  const change = s.change;
  return change ? [...s.conversation, { role: "assistant" as const, text: change }] : s.conversation;
}

type ApprovalPorts = Pick<Ports, "revision" | "check" | "prepare" | "quickCheck">;

function planRevision(ports: ApprovalPorts, s: State) {
  const requests = s.conversation.filter(m => m.role === "user");
  const commands = projectCommands(ports);
  // Only the imported history belongs to the proposal. New commits made
  // under this approval must not invalidate it as each ticket lands.
  const recovery: unknown[] = s.recoveredHead ? [s.recoveredHead, s.documentation ?? null] : [];
  if (s.recoveredHead && s.route === "wayfinder") {
    recovery.push(s.approved?.build || s.decision
      ? s.integrated.slice(0, s.integrated.findLastIndex(item => item.commit === s.recoveredHead) + 1)
      : s.integrated);
  }
  return ports.revision([s.route, s.base, s.spec, s.tickets, notesFor(s), commands, requests, s.evidence ?? [], s.map ?? null, s.agreement ?? null, s.clarifications ?? [], s.source ?? null,
    ...recovery]);
}

export function proposePlan(ports: ApprovalPorts, { previous, change, ...s }: State) {
  const revision = planRevision(ports, s);
  const direct = s.route === "small" || s.route === "ticket";
  if (s.recoveredHead && s.route === "wayfinder") {
    const text = [scope(s.spec!, s.tickets!, false),
      ...(s.clarifications?.length ? ["## Clarifications", ...s.clarifications.flatMap(c => [c.question, c.answer])] : []),
    ].join("\n\n");
    return reply({ ...s, revision }, "approval", text);
  }
  const text = s.source ? assignmentSummary(s) : proposal(s.spec!, s.tickets!, { direct, evidence: s.evidence, previous });
  return reply({ ...s, revision }, "approval", text);
}

// A turn runs to a durable human wait or a delivery outcome. There is no live
// model invocation or running XState actor while the user considers a proposal.
export function workflow(ports: Ports, initial: State, input: Command) {
  const { invoke, git, signal } = ports;
  const command: Command = input.type === "initialize" ? { type: "resume" }
    : initial.pendingPlan && input.type === "resume" ? { type: "say", text: initial.pendingPlan.text } : input;
  function revision(s: State) {
    return planRevision(ports, s);
  }
  function testingId(s: State) {
    return ports.revision(["testing", s.base, s.spec, notesFor(s), s.agreement, s.conversation.filter(m => m.role === "user")]);
  }
  function authorized(s: State) {
    if (s.approved?.build !== true || s.approved.revision !== revision(s)) throw new Error("Stale build authorization.");
    signal.throwIfAborted();
    ports.build?.started();
    return { revision: s.approved.revision, build: true } as const;
  }
  const discussingDemo = initial.phase === "prototyping" ||
    (initial.phase === "prototype" && initial.prototype?.kind === "ui" && !initial.prototype.verified);
  const discussing = input.type === "say" && (discussingDemo || !!initial.decision || !!initial.recoveredHead ||
    ["working", "blocked", "delivered", "interviewing", "mapped", "drafting", "slicing"].includes(initial.phase));
  const { save, implement, drain, finish, takeReview } = implementation(ports, initial);
  // Each invocation can stage a transcript. Only a scope-bearing checkpoint
  // accepts it. Explanations, invalid revisions and failed gates leave no turn.
  function exchange(resumeFrom?: number) {
    let next: string | undefined;
    return {
      planning: { history: ports.planningHistory(), resumeFrom, stage(value: string) { next = value; } },
      // A custom executor may complete a step without recording messages.
      // In that case the next job must receive the complete projection.
      get accepted() { return next ?? null; },
    };
  }
  // The prototype and direct actors take the first durable checkpoint for
  // their routes. Keep the pending transcript local until that succeeds.
  let pendingHistory: string | null | undefined;
  function leaveDemo(s: State) {
    const { prototype, base, discussion, ...rest } = s;
    return save(reply(rest, "question", "Prototype set aside. What should we consider next?"));
  }
  function propose(s: State, history?: string | null) {
    return save(proposePlan(ports, s), history);
  }
  function step(run: (s: State) => Promise<State>) {
    return fromPromise<State, State>(({ input }) => {
      signal.throwIfAborted();
      return run(input);
    });
  }
  const current = ({ context }: { context: { s: State } }) => context.s;
  const route = setup({
    types: { context: {} as { s: State; retriedCheck?: boolean }, output: {} as State },
    actors: {
      initialize: step(async s => {
        const { setup, ...rest } = s;
        if (input.type !== "initialize" || !setup || setup.kind === "needsCommit" || input.id !== setup.id) {
          throw new Error("Stale Git setup request.");
        }
        // The owner may have added files or initialized Git while the form was open.
        // Revisit the waiting step in that case, without applying the old permission.
        if (await git.baseline() !== setup.kind) return rest;
        signal.throwIfAborted();
        await runStep(ports, "initialize", () => git.initialize(setup.kind));
        return save({ ...rest, message: "Git is ready. Use /resume to continue." });
      }),
      interview: step(async s => {
        if (s.approved?.build) throw new Error("This effort cannot be edited during delivery. Start a new effort for changed scope.");
        if (command.type !== "say" || !command.text.trim()) throw new Error("Expected a change request.");
        const { pendingPlan, revision, testingId: testing, approved, ...snapshot } = s;
        const id = testing ?? revision;
        const plan = pendingPlan ?? (id && (s.phase === "testing" || s.phase === "approval" || s.phase === "planned")
          ? { phase: s.phase, id, text: command.text } : undefined);
        // Suspend approval until the interview settles, including across interruptions.
        // A revision to an imported assignment becomes a local proposal.
        const { discussion: recent, spec, tickets, base, prototype, resumeFrom, route, change, source, ...rest } = snapshot;
        const discussion = pendingPlan ? pendingPlan.discussion : recent;
        if (plan && !pendingPlan) save({ ...snapshot, phase: "interviewing",
          pendingPlan: discussion ? { ...plan, discussion } : plan });
        const demo = s.phase === "prototype" ? await checkDemo(ports, s) : undefined;
        // A detour reads the accepted interview without committing its private
        // discussion. Only the resolved change returns to the next job.
        const turn = demo || discussion ? undefined : exchange(resumeFrom);
        const planning = turn?.planning ?? {
          history: ports.planningHistory(), resumeFrom: resumeFrom ?? s.conversation.length,
        };
        const request = { role: "user", text: command.text } as const;
        const conversation = [...s.conversation,
          ...(plan?.phase === "testing" ? [{ role: "assistant" as const, text: s.message }] : []),
          ...(demo?.discussion ?? discussion ?? []), request];
        const { result: answer, sources } = await withScouts(invoke, s, { slot: "interview", conversation, ...noteContext(s), ...priorVerdicts(s.evidence),
          ...(demo && { prototype: { kind: demo.kind, brief: demo.brief, report: demo.report, artifact: demo.artifact, commit: demo.commit } }),
          ...(plan && { plan: plan.phase }),
          ...(s.agreement && { agreement: s.agreement, hasMap: !!s.map?.revision }) }, { planning });
        const edit: State = { ...rest, ...sources, conversation: [...s.conversation], phase: "interviewing", message: "Reviewing the requested changes." };
        if (!turn) edit.resumeFrom = planning.resumeFrom;
        if (answer.supersede?.length) edit.evidence = retainedEvidence(s.evidence, answer.supersede);
        if (demo) {
          const { kind, brief, artifact, commit, report } = await checkDemo(ports, s);
          const verdict = answer.verdict?.trim();
          if (!verdict && answer.kind === "question") {
            // The discussion belongs to this artifact and expires with it.
            return save({ ...s, ...sources, message: answer.text, prototype: { ...demo, discussion: [
              ...(demo.discussion ?? []), request, { role: "assistant", text: answer.text },
            ] } });
          }
          if (verdict) {
            edit.evidence = [...(edit.evidence ?? []), { kind, brief, artifact, commit, report, verdict }];
            edit.conversation.push(request);
          }
        }
        // Only scope-bearing requests enter the revision digest and downstream jobs.
        const { problem, notes } = withdrawNotes(s, answer.withdraw);
        if (problem && !plan) return save(reply(s, s.phase, problem));
        if (problem || answer.kind === "present" || answer.kind === "explain") {
          if (!plan) throw new Error("No plan to discuss.");
          const { discussion, ...current } = snapshot;
          return save({ ...current, ...sources, phase: plan.phase,
            ...(plan.phase === "testing" ? { testingId: plan.id } : { revision: plan.id }),
            ...(plan.phase === "planned" && { approved: { revision: plan.id, build: false } }),
            ...((problem || answer.kind === "explain") && { discussion: [request, { role: "assistant", text: problem ?? answer.text }] }) });
        }
        if (notes) edit.notes = notes;
        if (answer.notes?.length) edit.notes = mergeNotes(edit.notes, answer.notes);
        if (!demo) edit.conversation.push(request);
        if (plan && plan.phase !== "testing") {
          edit.previous = { spec: spec!, tickets: tickets!, base: base! };
        }
        // A new job needs the meaning of “do that” without the interview transcript.
        if ((discussion || plan?.phase === "testing") &&
          (answer.kind === "reslice" || answer.kind === "wayfinder" || (answer.kind === "spec" && s.map))) {
          edit.change = answer.text;
        }
        pendingHistory = turn?.accepted;
        if (answer.kind === "question") return save(reply(edit, "question", answer.text), pendingHistory);
        if (answer.kind === "prototype-ui" || answer.kind === "prototype-logic") {
          const prototype: Prototype = { kind: answer.kind === "prototype-ui" ? "ui" : "logic", brief: answer.text };
          return { ...edit, phase: "prototyping", prototype, resumeFrom: edit.resumeFrom ?? edit.conversation.length };
        }
        if (answer.kind === "wayfinder") return { ...edit, route: answer.kind, message: answer.text };
        if (!s.map && (answer.kind === "ticket" || answer.kind === "small")) {
          return { ...edit, route: answer.kind, agreement: answer.text, message: answer.text,
            ...assignment(answer.kind, answer.text, answer.testing!) };
        }
        const { previous } = edit;
        if (answer.kind === "reslice" && previous && plan && route !== "small" && route !== "ticket" && previous.base === await git.base()) {
          return save({ ...edit, route: "spec", phase: "slicing", base: previous.base, spec: previous.spec,
            message: "Keeping the agreed spec and revising the tickets." }, pendingHistory);
        }
        const agreement = s.map || answer.kind === "reslice" ? s.agreement ?? answer.text : answer.text;
        return save({ ...edit, route: "spec", phase: "drafting", agreement, message: "Preparing the spec." }, pendingHistory);
      }),
      prototyping: step(s => command.type === "resume" && s.base
        ? resumeDemo(ports, s, save)
        : startDemo(ports, s, s.prototype!.kind, s.prototype!.brief, save, pendingHistory)),
      verify: step(async s => {
        if (command.type !== "verify") throw new Error("Expected a UI origin.");
        return verifyDemo(ports, s, command.origin, save);
      }),
      back: step(async s => {
        if (s.phase !== "prototype" && s.phase !== "prototyping") throw new Error("No prototype to leave.");
        return leaveDemo(s);
      }),
      direct: step(async s => {
        if (command.type === "ticket") {
          if (s.phase !== "new") throw new Error("Open a new effort to start from a saved ticket.");
          if (await git.baseline() !== "ready") throw new TicketUnavailable("Open the Git project where this ticket was planned.");
          return propose({ ...s, ...handoff(ports, command.reference, await git.base()) });
        }
        if (s.route !== "ticket" && s.route !== "small") throw new Error("Expected a single assignment.");
        const history = s.route === "small" ? pendingHistory : null;
        const pause = await pauseForBaseline(ports, { ...s, phase: "assigning" }, save, history);
        if (pause) return pause;
        return propose({ ...s, base: await git.base() }, history);
      }),
      map: step(s => planning(ports, s, command, save,
        s.phase === "mapping" || pendingHistory === undefined ? ports.planningHistory() : pendingHistory)),
      draft: step(async s => {
        const pause = await pauseForBaseline(ports, s, save);
        if (pause) return pause;
        const base = await git.base();
        const turn = exchange(s.resumeFrom);
        const notes = settledDecisions(s).filter(d => d.researchRef);
        const spec = await invoke({ slot: "spec", conversation: draftingContext(s), agreement: s.agreement!, ...evidenceFor(s, notes) },
          { planning: turn.planning, readDecision: readSettled(notes, ports.objects) });
        const { change, resumeFrom, ...context } = s;
        const draft = { ...context, spec, base };
        const message = [spec.title, testingSummary(spec),
          "Does this cover what you want tested? Suggest changes or confirm to draft tickets. No build will start."].join("\n\n");
        return save({ ...draft, phase: "testing", testingId: testingId(draft), message }, turn.accepted);
      }),
      confirmTesting: step(async s => {
        if (command.type !== "confirmTesting" || s.phase !== "testing" || command.id !== s.testingId ||
          command.id !== testingId(s)) throw new Error("Stale testing confirmation.");
        if (s.base !== await git.base()) throw new Error("The project changed. Revise the test plan before continuing.");
        const { testingId: confirmed, discussion, ...draft } = s;
        return save({ ...draft, phase: "slicing", message: "Test plan agreed. Preparing the tickets." });
      }),
      slice: step(async s => {
        const turn = exchange(s.resumeFrom);
        const { tickets } = await invoke({ slot: "slice", conversation: draftingContext(s), spec: s.spec!,
          ...(s.previous && { previous: s.previous.tickets }), ...evidenceFor(s) }, { readDecision: decisionReader(s, ports.objects), planning: turn.planning });
        const { resumeFrom, ...sliced } = s;
        return propose({ ...sliced, tickets }, turn.accepted);
      }),
      discuss: step(s => {
        if (command.type !== "say") throw new Error("Expected a message.");
        if (discussingDemo) return discussDemo(ports, s, command.text, save, () => leaveDemo(s));
        return dialogue(ports, s, command.text, save, revision);
      }),
      approve: step(async s => {
        if (command.type !== "approve" || !["approval", "planned"].includes(s.phase) ||
          s.revision !== command.revision || revision(s) !== command.revision) throw new Error("Stale approval.");
        const approved = { revision: command.revision, build: command.build };
        const { discussion, ...snapshot } = s;
        if (s.source) checkSource(ports, s, await git.base());
        else if (approved.build && await git.base() !== s.base) throw new Error(s.decision || s.recoveredHead
          ? "The project changed. Continue from the original base " + s.base + " or start a new effort for the changed project."
          : "The project changed. Revise the plan before building.");
        if (!approved.build) return save(reply({ ...snapshot, approved }, "planned",
          s.decision ? "Answer saved. Work remains paused." : "Plan saved. No work started."));
        const { decision, ...plan } = snapshot;
        if (s.recoveredHead && !decision) {
          if (await git.head()) throw new Error("The destination branch already exists.");
          const intent = { restore: true as const, parent: recoveryParent(s), candidate: s.recoveredHead };
          const message = editsLanded(s) ? "Verification approved." : "Local build approved.";
          return save({ ...plan, intent, approved, phase: "working", message }, null);
        }
        return save({ ...plan, approved, phase: "working", message: "Local build approved." }, s.route === "small" ? undefined : null);
      }),
      document: step(async s => {
        authorized(s);
        return save(await prepareDocuments(ports, s));
      }),
      pause: step(drain),
      implement: step(async s => {
        const result = await implement(s, authorized(s));
        return "unchanged" in result ? save(declined(s, result.unchanged, reply)) : result;
      }),
      integrate: step(async s => {
        authorized(s);
        return runStep(ports, "integrate", async () => {
          const { intent, fix, repair, ...rest } = s;
          if (!intent) throw new Error("Missing integration candidate.");
          const { candidate, parent } = intent;
          const head = await git.head();
          if ("restore" in intent) {
            if (candidate !== s.recoveredHead || parent !== recoveryParent(s)) {
              throw new Error("Unexpected recovery commit.");
            }
            if (!head) await git.advance(parent, candidate, true);
            if (await git.head() !== candidate) throw new Error("Recovered branch changed.");
            return save(rest);
          }
          // An earlier process may have updated Git but missed the SQLite acknowledgement.
          if (head !== candidate) {
            if (head !== s.head || parent !== (s.head ?? s.base)) throw new Error("Unexpected integration head.");
            signal.throwIfAborted();
            await git.advance(parent, candidate, !s.head);
          }
          if (await git.head() !== candidate) throw new Error("Integration head moved.");
          if ("documentation" in intent) return save({ ...rest, phase: "working", head: candidate, documentation: candidate });
          const { id, worker } = intent;
          const integrated = [...s.integrated, { id, commit: candidate, ...(worker && { worker }) }];
          // A failed suite and a review finding each get one independent repair.
          // Count the commit only when Git has actually advanced, including on recovery.
          return save({ ...rest, phase: "working", head: candidate, integrated,
            ...(repair ? { repaired: true } : fix && { corrected: true }) });
        });
      }),
      review: step(async s => {
        const approved = authorized(s);
        let result: State;
        try {
          result = await review(s, ports, approved, reply, takeReview(s));
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof ReviewBlocked) {
            if (await git.head() !== s.head) throw new Error("Integration branch changed during verification.");
            return save(reply({ ...s, checks: error.checks, reviewBlock: error.reason }, "blocked", error.message));
          }
          if (!(error instanceof CheckFailure)) throw error;
          if (s.repaired) {
            throw new CommandFailure(error.message, (error.summary ?? "The full check failed.") +
              " Stopped after one repair. Resuming will recheck this commit without another edit.");
          }
          const head = s.head!;
          if (await git.head() !== head) throw new Error("Integration branch changed during verification.");
          result = { ...s, phase: "working", message: "The full check failed. Debugging the combined change.",
            repair: { head, diagnostic: error.message },
            fix: { id: "check-" + head, title: "Repair the failing project check",
              body: "Debug the combined implementation against the approved requirements and preserve the test coverage.", dependsOn: [] } };
        }
        return save(result);
      }),
    },
  });
  const accept = route.assign(({ event }) => ({ s: event.output }));
  const block = route.assign(({ context, event }) => {
    signal.throwIfAborted();
    const failure = event.error;
    if (failure instanceof CommandFailure && failure.summary) {
      const summary = failure instanceof CheckInterrupted
        ? failure.summary + " Resuming will recheck this commit before any edit." : failure.summary;
      return { s: save(reply({ ...context.s, diagnostics: failure.message }, "blocked", summary)) };
    }
    return { s: save(reply(context.s, "blocked", failure instanceof Error ? failure.message : String(failure))) };
  });
  const blocked = { target: "done", actions: block };
  const { discussion: _, setup: pendingSetup, diagnostics, ...withoutChat } = initial;
  if (pendingSetup && command.type !== "resume" && command.type !== "back") throw new Error("Resolve Git setup first.");
  const retrying = (command.type === "resume" && initial.phase === "blocked" && !initial.unresolved) ||
    (command.type === "approve" && command.build);
  let start = command.type === "say" || input.type === "initialize" ? initial
    : diagnostics && !retrying ? { ...withoutChat, diagnostics } : withoutChat;
  if (input.type === "resume" && canRecheckRepair(start)) {
    const { repair, fix, ...integrated } = start;
    start = integrated;
  }
  const machine = route.createMachine({
    id: "wayfinder", initial: input.type === "initialize" ? "initialize" : "start", context: { s: start }, output: current,
    states: {
      initialize: { invoke: { src: "initialize", input: current, onDone: { target: "start", actions: accept } } },
      start: { always: [
        { guard: () => command.type === "resume" && initial.phase === "assigning", target: "direct" },
        { guard: () => command.type === "ticket", target: "direct" },
        { guard: () => command.type === "approve", target: "approve" },
        { guard: () => command.type === "confirmTesting", target: "confirmTesting" },
        { guard: () => initial.phase === "mapping", target: "map" },
        { guard: () => command.type === "verify", target: "verify" },
        { guard: () => command.type === "back", target: "back" },
        { guard: () => command.type === "resume" && (initial.phase === "prototyping" || initial.phase === "prototype"), target: "prototyping" },
        { guard: () => (initial.phase === "mapped" || initial.phase === "drafting") && command.type === "resume", target: "draft" },
        { guard: () => initial.phase === "slicing" && command.type === "resume", target: "slice" },
        { guard: () => discussing, target: "discuss" },
        { guard: () => command.type === "say", target: "interview" },
        { guard: () => initial.phase === "working" || initial.phase === "blocked", target: "select" },
        { target: "done" },
      ] },
      interview: { invoke: { src: "interview", input: current, onDone: [
        { guard: ({ event }) => ["question", "prototype", "testing", "approval", "planned"].includes(event.output.phase) || !!event.output.discussion, target: "done", actions: accept },
        { guard: ({ event }) => event.output.phase === "prototyping", target: "prototyping", actions: accept },
        { guard: ({ event }) => event.output.phase === "slicing", target: "slice", actions: accept },
        { guard: ({ event }) => event.output.route === "wayfinder", target: "map", actions: accept },
        { guard: ({ event }) => event.output.route === "ticket" || event.output.route === "small", target: "direct", actions: accept },
        { target: "draft", actions: accept },
      ] } },
      prototyping: { invoke: { src: "prototyping", input: current, onDone: { target: "done", actions: accept } } },
      verify: { invoke: { src: "verify", input: current, onDone: { target: "done", actions: accept } } },
      back: { invoke: { src: "back", input: current, onDone: { target: "done", actions: accept } } },
      direct: { invoke: { src: "direct", input: current, onDone: { target: "done", actions: accept } } },
      map: { invoke: { src: "map", input: current, onDone: [
        { guard: ({ event }) => event.output.phase !== "mapped", target: "done", actions: accept },
        { target: "draft", actions: accept },
      ] } },
      draft: { invoke: { src: "draft", input: current, onDone: { target: "done", actions: accept } } },
      confirmTesting: { invoke: { src: "confirmTesting", input: current, onDone: { target: "slice", actions: accept } } },
      slice: { invoke: { src: "slice", input: current, onDone: { target: "done", actions: accept } } },
      discuss: { invoke: { src: "discuss", input: current, onDone: { target: "done", actions: accept } } },
      approve: { invoke: { src: "approve", input: current, onDone: { target: "select", actions: accept } } },
      select: { always: [
        { guard: ({ context: { s } }) => !s.approved?.build || !!s.unresolved || !!s.reviewBlock || s.phase === "delivered", target: "done" },
        { guard: () => !!ports.build?.pausing, target: "pause" },
        { guard: ({ context: { s } }) => !!s.intent, target: "integrate" },
        { guard: ({ context: { s } }) => !s.documentation && !!notesFor(s).length, target: "document" },
        { guard: ({ context: { s } }) => !!s.fix || !editsLanded(s), target: "implement" },
        { target: "review" },
      ] },
      pause: { invoke: { src: "pause", input: current, onDone: { target: "done", actions: accept }, onError: blocked } },
      document: { invoke: { src: "document", input: current, onDone: { target: "select", actions: accept }, onError: blocked } },
      implement: { invoke: { src: "implement", input: current, onDone: [
        { guard: ({ event }) => event.output.phase !== "working", target: "done", actions: accept },
        { target: "select", actions: accept },
      ], onError: blocked } },
      integrate: { invoke: { src: "integrate", input: current, onDone: { target: "select", actions: accept } } },
      review: { invoke: { src: "review", input: current, onDone: [
        { guard: ({ event }) => !!event.output.fix, target: "select", actions: accept },
        { target: "done", actions: accept },
      ], onError: [
        // Repeat the whole check on the pinned commit once per turn. A timeout
        // already spent its budget and must wait for an explicit resume.
        { guard: ({ context, event }) => !context.retriedCheck && !signal.aborted && !ports.build?.pausing &&
          event.error instanceof CheckInterrupted && event.error.reason === "io",
          target: "review", reenter: true, actions: route.assign({ retriedCheck: true }) },
        blocked,
      ] } },
      done: { type: "final" },
    },
  });
  return { machine, finish: discussing ? async () => {} : finish };
}
