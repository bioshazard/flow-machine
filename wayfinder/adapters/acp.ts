import { hasSeparateQuickCheck, supportsTestFile } from "./check.ts";
import { pathToFileURL } from "node:url";
import { NoModels, type Activity, type AuthorizeCommand, type AuthorizeTool, type Backend, type Model, type StdioServer } from "../../lib/agent-session.ts";
import { flowActivity } from "../../lib/flow-activity.ts";
import { activityLabel as label } from "../application/build-status.ts";
import { assignmentSummary, TicketUnavailable } from "../application/handoff.ts";
import { canRecheckRepair, canResumeVerification } from "../application/implementation.ts";
import { notesFor, showNotes } from "../application/documents.ts";
import { isMappingInput, overview, preview } from "../application/mapping.ts";
import { frontier, scope, verificationLabel } from "../domain/delivery.ts";
import { canSummarize, hasProposal, proposalHint, proposalView, reviewSummary } from "./acp/proposal.ts";
import { draftSummary } from "./acp/draft.ts";
import { buildActivity } from "./acp/build.ts";
import { researchActivity } from "./acp/research.ts";
import { personalContext, type PersonalSkill } from "../application/personal.ts";
import type { Command, Effort, ObserveStep, ObserveWorker, Outcome, Review, State, Step, TicketRecord, Worker } from "../application/ports.ts";

const budgetOptions = [
  { id: "standard", name: "Standard", description: "Shorter runs with up to two ticket workers at once." },
  { id: "generous", name: "Generous", description: "Larger token, tool and time limits with up to four ticket workers at once." },
] as const;
type Budget = typeof budgetOptions[number]["id"];

type Connect = (options: {
  budget?: Budget;
  authorizeCommand?: AuthorizeCommand;
  authorizeTool?: AuthorizeTool;
  stdioServer?: StdioServer;
  onTrace: ReturnType<typeof flowActivity>["trace"];
  onResearchQueue(remaining: number, finished: number): void;
  onStep: ObserveStep;
  repo: string; id: string; model: string; resume: boolean; progress(text: string): void; onWorker: ObserveWorker;
}) => Effort;

function shortCommit(id: string) {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id) ? id.slice(0, 10) : id;
}

// Clients such as T3 render read/search as file operations. Keep the
// external source visible without sending a query, URL or private path.
function contextLabels(source: string) {
  return {
    search_context: { title: "Search " + source, kind: "other" },
    read_context: { title: "Read from " + source, kind: "other" },
  } as const;
}

function assignment(worker: Worker) {
  if (worker.slot === "scout") {
    // The question and source ID can contain private project details.
    const source = !worker.source ? "project files" : worker.source === "web" ? "the public web" :
      worker.source === "t3-issues" ? "project issues" : worker.source === "t3-prs" ? "project pull requests" :
      worker.source === "gitlab" ? "GitLab" : worker.source.startsWith("gitlab:") ? "GitLab issues" : "an approved source";
    return {
      title: "Check " + source, question: "Look for evidence in " + source + " before the next question.",
      tools: worker.source ? contextLabels(source) : undefined,
    };
  }
  if (worker.slot === "research") {
    const title = label(worker.title, 88);
    return {
      title: "Research · " + title,
      question: `Look for evidence about “${title}” in the project and approved sources.`,
    };
  }
  if (worker.slot === "implement") {
    const id = label(worker.ticketId, 24);
    const ticket = id + " · " + label(worker.title, 88);
    const parent = shortCommit(worker.parent);
    if (worker.deferred) {
      const merging = worker.recovery === "merge";
      const task = merging ? `Reconcile ${ticket} with the changes on ${parent}.`
        : `Prepare this batch in a separate worktree based on ${parent}.`;
      return {
        title: (merging ? "Merge · " : "Implement · ") + ticket,
        toolLabel: merging ? "Merge · " + id : id,
        question: task + " Verification is deferred until all batches land.",
      };
    }
    if (worker.recovery === "merge") return {
      title: "Merge · " + ticket,
      toolLabel: "Merge · " + id,
      question: `Reconcile ${ticket} with the changes on ${parent} and check the result.`,
    };
    if (worker.recovery === "check") return {
      title: "Debug the combined change",
      toolLabel: "Repair checks",
      question: `Repair the failure on ${parent} and rerun the full project check.`,
    };
    if (worker.correction) return {
      title: "Correction · " + ticket,
      toolLabel: "Correction · " + id,
      question: `Address the review findings in a separate worktree based on ${parent}.`,
    };
    if (worker.continuesInterview) return {
      title: "Implement the agreed change",
      toolLabel: "Agreed change",
      question: `Use the interview context and agreed tests in a separate worktree based on ${parent}.`,
    };
    return {
      title: "Implement · " + ticket,
      toolLabel: id,
      question: `Start fresh from this ticket and the approved spec. Implement and test in your own worktree based on ${parent}.`,
    };
  }
  if (worker.focused) return {
    title: worker.slot === "specReview" ? "Focused spec check" : "Focused standards check",
    question: `Verify the requested findings or clarifications on ${shortCommit(worker.head)}.`,
  };
  return worker.slot === "specReview"
    ? { title: "Spec review", question: `Independently check ${shortCommit(worker.head)} against the approved spec and tickets.` }
    : { title: "Standards review", question: `Independently check ${shortCommit(worker.head)} against the repository standards.` };
}

const steps: Record<Step, string> = {
  initialize: "Initialize Git", saveSpec: "Save the agreed spec", savePlan: "Save the delivery plan",
  saveMap: "Save map decisions", document: "Prepare project documents", combine: "Combine parallel changes",
  verifyCandidate: "Check the candidate in a clean worktree", integrate: "Integrate the change",
  check: "Check the combined change", verify: "Check UI variant loading and navigation",
};

function observe(emit: (activity: Activity) => void, build: ReturnType<typeof buildActivity>,
  researchBackground: () => boolean, clientName?: string, nestedWorkers = false) {
  const research = researchActivity(emit, researchBackground);
  const flow = flowActivity(emit, {
    // Other harnesses already appear as workers with their own identities.
    harness: {
      interview: "Review the request", discuss: "Review the feedback", liveDiscuss: "Explain build progress", plan: "Map the open decisions",
      grill: "Work through a decision", spec: "Draft the specification and tests", slice: "Break the spec into tickets",
      logic: "Prototype the behavior", ui: "Prototype the interface",
    },
    tool: {
      list: { title: "List project files", kind: "search" },
      read: { title: "Read project file", kind: "read" },
      read_artifact: { title: "Read artifact", kind: "read" },
      copy_artifact: { title: "Copy artifact", kind: "edit" },
      write: { title: "Write project file", kind: "edit" },
      edit: { title: "Edit project file", kind: "edit" },
      review_change: { title: "Request spec and standards reviews", kind: "other" },
      check: { title: "Run project checks", kind: "execute" },
      test_file: { title: "Run a focused test file", kind: "execute" },
      load_skill: { title: "Load skill", kind: "read" },
      read_decision: { title: "Read saved decision", kind: "read" },
      read_planning_ticket: { title: "Read planning ticket", kind: "read" },
      read_review_file: { title: "Inspect files for review", kind: "read" },
      read_prototype: { title: "Inspect prototype", kind: "read" },
      read_source: { title: "Read research source", kind: "read" },
      search_host_tools: { title: "Find a host tool", kind: "other" },
      call_host_tool: { title: "Call a host tool", kind: "other" },
      bash: { title: "Run Bash", kind: "execute" },
      stop_bash: { title: "Stop a background command", kind: "execute" },
      ...contextLabels("approved sources"),
    },
  });
  const onWorker: ObserveWorker = worker => {
    const id = crypto.randomUUID();
    const group = worker.slot === "research" ? research.current : undefined;
    const owner = group?.id ?? flow.currentChild();
    // T3 gives top-level workers their own cards. Keep requested reviews with the requesting worker.
    const sibling = clientName === "t3-code" && !nestedWorkers && !!build.id && !owner && worker.slot === "implement";
    const parentId = sibling ? undefined : owner ?? build.id;
    const background = sibling || (worker.slot === "research" && !group && researchBackground());
    if (build.id) build.workers.add(worker);
    const kind = worker.slot === "research" || worker.slot === "scout" ? "search" : "other";
    const { title, question, tools, toolLabel } = assignment(worker);
    // On shared timelines keep the ticket visible without repeating its title on every call.
    const prefix = !parentId ? undefined : build.id && clientName === "t3-code" ? toolLabel ?? title : title;
    emit({ type: "child", id, status: "running", background, kind, title, question, ...(parentId && { parentId }) });
    const finish = (outcome: Outcome) => {
      build.workers.delete(worker);
      group?.finish(outcome);
      const { status } = outcome;
      if (status !== "completed") return emit({ type: "child", id, status });
      // Clients that fold descendants into one thread still need attribution.
      const reportToParent = (report: string) =>
        emit({ type: "child", id, status, report: parentId ? title + " · " + report : report });
      if ("scout" in outcome) {
        const report = {
          found: "Found evidence for the interview.",
          partial: "Found evidence for part of the request. Some questions remain open.",
          blocked: "Could not verify the requested facts.",
        }[outcome.scout];
        return reportToParent(report);
      }
      if ("research" in outcome) {
        const report = outcome.research === "found" ? "Found a cited answer."
          : outcome.research === "handoff" ? "Saved cited progress for the next researcher." : "The available sources left the question open.";
        return reportToParent(report);
      }
      if ("candidate" in outcome && worker.slot === "implement" && worker.deferred) {
        return emit({ type: "child", id, status,
          report: `Candidate ${shortCommit(outcome.candidate)} prepared. Integration is pending. Verification is deferred.` });
      }
      const commit = "head" in worker ? shortCommit(worker.head) : "changes";
      const report = "question" in outcome ? outcome.question : "unchanged" in outcome
        ? outcome.unchanged : "candidate" in outcome
        ? `Candidate ${shortCommit(outcome.candidate)} passed the intermediate check. Integration is pending.`
        : `Reviewed ${commit} · ${outcome.findings} blocking finding${outcome.findings === 1 ? "" : "s"}` +
          (outcome.observations ? ` · ${outcome.observations} advisory` : "");
      reportToParent(report);
    };
    return Object.assign(finish, { within: <T>(run: () => Promise<T>) => flow.within(id, run, tools, prefix) });
  };
  const onStep: ObserveStep = step => {
    const start = () => flow.step(step, steps[step]);
    if (!build.id || flow.currentChild()) return start();
    const key = Symbol();
    build.steps.set(key, step);
    const finish = flow.within(build.id, start);
    return status => { build.steps.delete(key); finish(status); };
  };
  return { onWorker, onResearchQueue: research.onResearchQueue, onTrace: flow.trace, onStep };
}

const buildCommands = [
  { name: "pause", description: "Finish current build work and pause before starting more" },
  { name: "stop", description: "Interrupt the build now and keep completed checkpoints" },
];

const commands = [
  { name: "upgrade", description: "Copy an interview, map or paused build into this release without starting work", input: { hint: "Source session ID" } },
  { name: "fork-plan", description: "Review a blocked plan or resume verification of an interrupted local change", input: { hint: "Source session ID" } },
  { name: "fork-map", description: "Copy a saved map into this new effort for review", input: { hint: "Source session ID" } },
  { name: "sources", description: "Review external findings and open questions without repeating the lookup" },
  { name: "access", description: "Show the model, project check and sources available to scouts" },
  { name: "ids", description: "Show exact identifiers and Git commits for this effort" },
  { name: "status", description: "Show the current state without starting any work" },
  { name: "proposal", description: "Inspect the current spec and ticket breakdown", input: { hint: "Optional full, spec or ticket number" } },
  { name: "docs", description: "Read the glossary terms and decisions for this effort" },
  { name: "spec", description: "Read the latest spec published in this effort" },
  { name: "ticket", description: "Review a saved ticket in a new effort", input: { hint: "Ticket reference from /tickets" } },
  { name: "research", description: "List research notes or read one with its sources", input: { hint: "Optional decision ticket ID" } },
  { name: "checks", description: "Inspect the latest check output or failure details" },
  { name: "tickets", description: "List saved tickets, or read one", input: { hint: "Optional decision or delivery and ticket ID" } },
  { name: "reviews", description: "Show the saved standards and spec reviews by commit" },
  { name: "init", description: "Approve an empty first Git commit", input: { hint: "Setup name from /status" } },
  { name: "resume", description: "Resume planning, recover a demo or continue an approved build" },
  { name: "tests", description: "Agree to the proposed tests and draft tickets without building", input: { hint: "Test plan name" } },
  { name: "plan", description: "Approve the plan without building", input: { hint: "Revision name" } },
  { name: "implement", description: "Review the current plan and choose whether to build locally" },
  { name: "build", description: "Review the plan or approve a specific revision for a local build", input: { hint: "Optional revision name to approve" } },
  { name: "map", description: "Review the map or a pending draft", input: { hint: "Use full to read the entire draft" } },
  { name: "next", description: "Open a ready planning question", input: { hint: "Optional question title" } },
  { name: "skip", description: "Propose taking the active question out of scope", input: { hint: "Reason" } },
  { name: "back", description: "Leave a demo or return from an unsaved map to the interview" },
  { name: "verify", description: steps.verify, input: { hint: "http://localhost:PORT" } },
  { name: "review", description: "Save or discard the exact Wayfinder draft shown", input: { hint: "save or discard and draft name" } },
];

function report({ standards, spec, focus }: Review) {
  return [
    ...(focus ? [`Focused verification · Standards at \`${shortCommit(focus.standards)}\` · Spec at \`${shortCommit(focus.spec)}\`\n`] : []),
    "## Standards", standards.summary,
    ...standards.findings.map(f => `- \`${f.standardPath}\` · “${f.ruleQuote}” — ${f.detail}`),
    ...standards.observations.map(text => "- Advisory · " + text),
    "\n## Spec", spec.summary,
    ...spec.findings.map(f => `- “${f.requirementQuote}” — ${f.detail}`),
    ...(spec.question ? ["Open question · " + spec.question] : []),
    `\nFindings · Standards ${standards.findings.length + standards.observations.length} (${standards.observations.length} advisory) · Spec ${spec.findings.length}`,
  ].join("\n");
}

function sources(state: State, effort: Effort, ticket?: TicketRecord) {
  // The ticket store keeps the accepted plan while its replacement is being drafted.
  if (ticket?.kind === "delivery" && (!state.approved || state.approved.revision !== state.revision)) return "";
  const evidence = (state.evidence ?? []).filter(e => ticket?.kind !== "decision" || e.questionId === ticket.id);
  return evidence.map(({ artifact, commit, kind, verdict }) => {
    const path = effort.prototypePath?.(artifact, kind);
    const link = path ? "[Open prototype](<" + pathToFileURL(path).href + ">)" : "Prototype checkout unavailable";
    return link + " · `" + shortCommit(commit) + "`" + (ticket || state.phase === "approval" ? "" : " · " + verdict);
  }).join("\n\n");
}

function hasCurrentCheck(state: State) {
  return !!state.head && (state.reviews?.at(-1)?.head === state.head || !!state.reviewBlock && !!state.checks);
}

function workSummary(state: State, branch: string) {
  const landed = new Map(state.integrated.map(i => [i.id, shortCommit(i.commit)]));
  const pending = new Set(state.prepared?.map(c => c.id));
  const checked = hasCurrentCheck(state) && !state.diagnostics && !state.repair;
  return [
    state.spec?.title, "Integration branch `" + branch + "`" + (state.base ? " from `" + shortCommit(state.base) + "`" : ""),
    ...(state.tickets ?? []).map(t => {
      const blockers = t.dependsOn.filter(id => !landed.has(id));
      const status = landed.has(t.id) ? "Landed " + landed.get(t.id)
        : state.intent?.id === t.id ? "Integration pending"
        : pending.has(t.id) ? (t.verification === "deferred" ? "Prepared" : "Checked") + ", awaiting integration"
        : blockers.length ? "Waiting on " + blockers.join(", ")
        : t.verification === "integrate" && state.head
          ? (checked ? "Full check passed on " : "Awaiting a passing check on ") + shortCommit(state.head)
        : "Pending";
      const verification = t.verification === "deferred" ? "Checks deferred to the combined commit" : verificationLabel(t);
      return ["- " + t.id, t.title, status, verification].filter(Boolean).join(" · ");
    }),
  ].filter(Boolean).join("\n");
}

function savedVerification(ticket: TicketRecord) {
  if (ticket.kind !== "delivery") return "";
  if (ticket.verification === "deferred" && ticket.status !== "open") {
    return "Checks deferred to the combined commit";
  }
  if (ticket.verification === "integrate" && ticket.status === "resolved") return "Full check passed on the combined commit";
  return verificationLabel(ticket);
}

function workerChecks(effort: Effort) {
  return [
    hasSeparateQuickCheck(effort.check, effort.quickCheck) && "Workers can run the full check during implementation. The host runs it again on the combined commit.",
    supportsTestFile(effort.check) && "Workers can also run individual test files with this command.",
  ].filter(Boolean);
}

// Render the same host facts at approval and on reconnect. They do not belong
// in the interview transcript or in an agent's description of the plan.
function workerBudget({ budget }: Effort, state?: State) {
  if (!budget) return [];
  const name = budget.name[0].toUpperCase() + budget.name.slice(1);
  const small = state?.route === "small";
  const label = small ? " for this small build" : " per fresh implementation worker";
  const limits = small ? budget.smallBuild : budget.implement;
  const accounting = limits.tokenAccounting === "exclude-cache-reads" ? "excluding" : "including";
  const capacity = small ? "" : " Up to " + budget.implementationWorkers + " ticket workers at once.";
  return [name + " budget" + label + " · " + limits.tokens.toLocaleString("en-US") +
    " tokens " + accounting + " cache reads, " + limits.toolCalls + " tool calls, " + limits.wallMs / 60_000 + " minutes." + capacity];
}

function artifactAccess(effort: Effort, state?: State) {
  return (effort.artifacts ?? []).filter(a => !state || state.tickets?.some(t => t.id === a.ticket))
    .map(a => "Ticket `" + a.ticket + "` can read and copy `" + a.id + "` (" + a.files + " files, " +
      a.bytes + " bytes, " + a.digest.slice(7, 19) + ").");
}

function buildDetails(state: State, effort: Effort) {
  const notes = showNotes(notesFor(state));
  return [
    ...(notes ? ["## Project documents for the local branch", "", notes, ""] : []),
    "Revision `" + effort.aliases.name(state.revision!) + "`",
    "Local branch `" + effort.branch + "` from `" + shortCommit(state.recoveredHead ?? state.base!) + "`",
    ...workerBudget(effort, state),
    ...artifactAccess(effort, state),
    ...(effort.prepare ? ["Prepare each worktree · " + JSON.stringify(effort.prepare)] : []),
    ...(effort.quickCheck ? ["Intermediate check · " + JSON.stringify(effort.quickCheck)] : []),
    (effort.quickCheck ? "Final check · " : "Project check · ") + JSON.stringify(effort.check),
    ...workerChecks(effort),
    "A build runs project code in worktrees. No push or merge to main.",
  ].join("\n");
}

function pendingRecovery(state: State) {
  return (state.phase === "approval" || state.phase === "planned") && !state.decision && !state.approved?.build
    ? state.recoveredHead : undefined;
}

function remainingWork(state: State) {
  const tickets = state.tickets!;
  const ready = frontier(tickets, state.integrated);
  const count = tickets.length - state.integrated.length;
  return [
    state.integrated.length + " of " + tickets.length + " tickets integrated at `" + shortCommit(state.recoveredHead!) + "`.",
    "Approval starts a new branch there for the remaining " + count + (count === 1 ? " ticket." : " tickets."),
    ready.length && "Next up · " + ready.slice(0, 3).map(t => label(t.title, 100)).join(", "),
  ].filter(Boolean).join(" ");
}

const buildPaused = "Build paused. Use `/implement` to review and continue.";
const verificationPaused = "Verification paused. Say when you’re ready to continue or review the change with `/status`.";
const reopenApproval = "Say when you’re ready or use `/implement` to review and confirm.";

function savedPlan(state: State, effort: Effort, forms: boolean) {
  if (pendingRecovery(state)) return state.route === "wayfinder" ? buildPaused : verificationPaused;
  const build = forms ? reopenApproval
    : "Build locally with `/build " + effort.aliases.name(state.revision!) + "`.";
  return state.message + " Review with `/status`. " + build;
}

function identifiers(state: State, effort: Effort) {
  const lines: string[] = [];
  function named(label: string, id?: string) {
    if (id) lines.push(label + " `" + effort.aliases.name(id) + "` · `" + id + "`");
  }
  if (state.setup && state.setup.kind !== "needsCommit") named("Git setup", state.setup.id);
  named("Test plan", state.testingId);
  named("Map draft", state.map?.pending?.id);
  named("Revision", state.revision);
  named("Source ticket", state.source?.reference);
  for (const ticket of effort.tickets.list()) {
    if (ticket.kind === "delivery") named("Ticket " + ticket.id, ticket.reference);
  }
  lines.push("Branch `" + effort.branch + "`");
  if (state.base) lines.push("Starting commit `" + state.base + "`");
  if (state.head) lines.push("Head `" + state.head + "`");
  for (const item of state.integrated) lines.push("Integrated " + item.id + " · `" + item.commit + "`");
  for (const review of state.reviews ?? []) lines.push("Reviewed `" + review.head + "`");
  for (const demo of state.evidence ?? []) lines.push("Prototype `" + demo.commit + "`");
  return lines.join("\n");
}

// Translate only references in messages generated by the workflow. Leave
// user text, evidence, file paths and tool output alone.
function presentation(message: string, state: State, effort: Effort) {
  // Replace only the exact host-rendered scope. Keep change notices, prototype
  // decisions and review questions intact, including on reconnect.
  if (canSummarize(state)) {
    message = message.replace(scope(state.spec, state.tickets, false), () => reviewSummary(state));
  }
  if (state.source) {
    const ref = state.source.reference;
    message = message.replace("Source ticket `" + ref + "`", "Source ticket `" + effort.aliases.name(ref) + "`");
  }
  if (state.head && message.startsWith("Reviewed commit " + state.head)) {
    return message.replace(state.head, shortCommit(state.head));
  }
  return message;
}

function buildLabel(state: State) {
  if (state.phase === "planned") return "Build this revision locally";
  return state.decision ? "Approve and continue" : "Approve and build locally";
}

function display(state: State, effort: Effort, view: "status" | "form" | "message" = "message") {
  if (state.setup) {
    const action = state.setup.kind === "needsCommit" ? "" :
      "\n\nUse `/init " + effort.aliases.name(state.setup.id) + "` to approve setup, or `/resume` to check again.";
    const back = state.prototype || state.phase === "mapping" ? "\n\nUse `/back` to skip the prototype." : "";
    return state.message + action + back;
  }
  const { branch } = effort;
  const { phase } = state;
  const revision = state.revision && effort.aliases.name(state.revision);
  const latest = state.reviews?.at(-1);
  const status = view === "status";
  const message = [
    presentation(state.message, state, effort),
    status && (phase === "question" || phase === "testing") && notesFor(state).length > 0 &&
      "Use `/docs` to review the terms and decisions captured so far.",
    status && latest && latest.head === state.head && !state.decision && report(latest),
    status && phase !== "mapping" && state.map && "Use `/map` to inspect the decisions and sources.",
    (phase === "approval" || phase === "planned" || status && phase === "delivered") && sources(state, effort),
  ].filter(Boolean).join("\n\n");
  if (state.prototype) {
    const { artifact, kind } = state.prototype;
    const path = artifact && effort.prototypePath?.(artifact, kind);
    const title = kind === "logic" ? "Open the demo" : "Review the private checkout";
    const location = path ? "[" + title + "](<" + pathToFileURL(path).href + ">)"
      : "Use `/resume` to prepare the demo.";
    const leave = phase === "mapping" ? "Use `/back` to discuss the question without the demo. Use `/skip <reason>` to propose excluding it."
      : "Use `/back` to leave the demo.";
    const launch = path && kind === "ui" && !state.prototype.verified && effort.shell &&
      "You can ask me to start the demo and check its link.";
    return [message, location, launch, !state.map?.pending && leave].filter(Boolean).join("\n\n");
  }
  if (phase === "mapping") {
    const map = state.map;
    if (status && !map?.pending && !message.includes("/map")) return message + "\n\nUse `/map` to review planning decisions.";
    if (map?.active && !map.pending && map.conversation.length === 1 && map.conversation[0].text === state.message) {
      const question = map.questions.find(q => q.id === map.active);
      if (map.decisions.some(d => d.researchRef && question?.blockedBy.includes(d.id))) {
        return message + "\n\nResearch notes · `/research`";
      }
    }
    return message;
  }
  if (phase === "mapped") return message + "\n\nUse `/resume` to draft the spec and propose tests.";
  if (phase === "testing" && state.testingId) return message + "\n\nConfirm with `/tests " + effort.aliases.name(state.testingId) + "`.";
  if (phase === "interviewing") return "Plan discussion interrupted. Use `/resume` before approving or revising the plan.";
  if (phase === "drafting" || phase === "slicing") {
    return message + "\n\nUse `/resume` to continue from this step.";
  }
  if (phase === "decision") {
    return [message, status && workSummary(state, branch), "Reply with your answer. You’ll review it before work continues."].filter(Boolean).join("\n\n");
  }
  if ((phase === "approval" || phase === "planned") && revision) {
    const recovered = pendingRecovery(state);
    if (recovered && state.route === "wayfinder") {
      return [
        "## " + state.spec!.title, remainingWork(state),
        ...(state.clarifications ?? []).map(c => c.question + "\n\n" + c.answer),
        "I’ll check and review the combined change, including the integrated work.",
        proposalHint, buildDetails(state, effort),
        view !== "form" && "Send `/build " + revision + "` to continue the build.",
      ].filter(Boolean).join("\n\n");
    }
    if (recovered) {
      return [
        "Continue verification of the existing change at `" + shortCommit(recovered) + "`?",
        "I’ll rerun the project check, then run the spec and standards reviews in parallel. I may make local fixes if checks or reviews find a problem.",
        scope(state.spec!, state.tickets!, true), sources(state, effort), buildDetails(state, effort),
        view !== "form" && "Send `/build " + revision + "` to continue verification.",
      ].filter(Boolean).join("\n\n");
    }
    const saved = phase === "planned" && (state.source ? presentation(assignmentSummary(state), state, effort)
      : canSummarize(state) ? (status ? proposalView(state) : reviewSummary(state))
      : state.spec && state.tickets && scope(state.spec, state.tickets, state.route === "small" || state.route === "ticket"));
    const answers = phase === "planned" ? state.clarifications?.map(c => c.question + "\n\n" + c.answer) : [];
    const commands = phase === "approval"
      ? `Send \`/plan ${revision}\` to save without building or \`/build ${revision}\` to approve a local build.`
      : `Send \`/build ${revision}\` to approve a local build.`;
    return [message, saved, ...(answers ?? []), buildDetails(state, effort),
      hasProposal(state) && proposalHint, view !== "form" && commands].filter(Boolean).join("\n\n");
  }
  if (state.unresolved) return [message, status && workSummary(state, branch),
    "See `/reviews` for open findings. Start follow-up work from `" + shortCommit(state.head!) + "`."].filter(Boolean).join("\n\n");
  if (phase === "working" || phase === "blocked") {
    if (state.reviewBlock && state.head) {
      const advice = {
        binary: "For automated review, start a new effort without the binary changes.",
        diff: "For automated review, split the change into smaller efforts.",
        standards: "Before starting a new effort, ask the project owner to confirm that the standards files use UTF-8 and fit within the review limits.",
        empty: "Compare the ticket commits with the starting commit. If changes canceled each other out, start a new effort for the missing behavior.",
      }[state.reviewBlock];
      return [message, status && workSummary(state, branch),
        "The full check passed on `" + shortCommit(state.head) + "`. Inspect the output with `/checks` and review local branch `" + branch + "` manually.",
        advice].filter(Boolean).join("\n\n");
    }
    const next = canRecheckRepair(state) ? "Use `/checks` for details. `/resume` rechecks this commit before any further edit."
      : state.diagnostics ? "Use `/checks` for details or `/resume` to retry." : "Use `/resume` to continue.";
    return [message, status && workSummary(state, branch), next].filter(Boolean).join("\n\n");
  }
  if (phase === "delivered") {
    const location = "Local branch `" + branch + "`" + (status && state.head ? " at `" + shortCommit(state.head) + "`" : "");
    if (!status) return message + "\n\n" + location + " · `/reviews`";
    return [message, location,
      state.tickets?.some(t => t.verification === "deferred") && "The full project check covered all deferred batches together.",
      effort.prepare && "Worktree preparation " + JSON.stringify(effort.prepare),
      effort.quickCheck && "Intermediate check " + JSON.stringify(effort.quickCheck),
      "Project check " + JSON.stringify(effort.check), state.checks && "Check output · `/checks`"].filter(Boolean).join("\n\n");
  }
  return message || "What would you like to change?";
}

function parse(input: string, { phase, revision, testingId, prototype, setup }: State,
  aliases: Effort["aliases"]): Command | undefined {
  // Resolve one exact argument. The existing phase and revision guards still
  // decide whether that target is valid for the current effort.
  const action = /^(\/(?:init|plan|build|tests|ticket|review (?:save|discard))) (\S+)$/.exec(input);
  if (action) input = action[1] + " " + (aliases.resolve(action[2]) ?? action[2]);
  if (phase === "new" && input.startsWith("/ticket ")) return { type: "ticket", reference: input.slice(8).trim() };
  if (input === "/resume") return { type: "resume" };
  if (input === "/back" && (prototype || phase === "mapping")) return { type: "back" };
  if (setup) {
    if (setup.kind !== "needsCommit" && input === "/init " + setup.id) return { type: "initialize", id: setup.id };
    return;
  }
  if (prototype?.kind === "ui" && input.startsWith("/verify ")) return { type: "verify", origin: input.slice(8).trim() };
  if (phase === "mapping") return isMappingInput(input) ? { type: "say", text: input } : undefined;
  if (phase === "testing" && testingId && input === "/tests " + testingId) return { type: "confirmTesting", id: testingId };
  if (revision && (phase === "approval" || phase === "planned")) {
    if (input === "/plan " + revision) return { type: "approve", revision, build: false };
    if (input === "/build " + revision) return { type: "approve", revision, build: true };
  }
  if (input && !input.startsWith("/")) return { type: "say", text: input };
}

// T3 adds instructions to the first request and can append runtime information to any turn.
// Only the operator's leading token can invoke a skill. Leave ordinary turns untouched.
function personalRequest(input: string, clientName?: string) {
  let text = input.trim();
  if (clientName === "t3-code") {
    text = text.replace(/\n<runtime_info>In case you're asked: you are running in T3 Code.*<\/runtime_info>$/s, "").trimEnd();
    const wrapped = /^<user_request>\n(.*?)\n<\/user_request>\n+<t3_code_instructions>.*<\/t3_code_instructions>$/s.exec(text);
    if (wrapped) text = wrapped[1].trim();
  }
  const match = /^\$([a-zA-Z]\S*)(?:\s+(.*))?$/s.exec(text);
  if (match) return { name: match[1], args: match[2] ?? "" };
}

export function backend(models: Model[], connect: Connect, workflow?: { model: string; budget: Budget; nestedWorkers?: boolean },
  personal: readonly PersonalSkill[] = []): Backend {
  const skills = personal.map(({ name, description }) => ({ name: "$" + name, description }));
  return {
    name: "wayfinder",
    async open({ cwd, id, resume, emit, signal, background, clientName, authorizeCommand, authorizeTool, stdioServer }) {
      signal.throwIfAborted();
      if (!models.length) throw new NoModels("Sign in to a Pi provider first.");
      let model = models[0].id;
      let selected: Budget | undefined;
      let active: AbortController | undefined;
      let effort: Effort | undefined;
      const build = buildActivity(emit, state => display(state, effort!));
      const activity = observe(emit, build, () => effort?.execution?.research !== "foreground", clientName, workflow?.nestedWorkers);
      const start = () => connect({
        repo: cwd, id, model, resume, authorizeCommand, authorizeTool, stdioServer, ...activity,
        budget: model === workflow?.model ? selected : undefined,
        progress: text => emit({ type: "message", text: text + "\n\n" }),
      });
      // Discovery and picker changes must not start an effort or pin a composition.
      if (resume) effort = start();
      function selection() {
        if (!workflow || (effort?.model ?? model) !== workflow.model) return;
        // T3 shares discovered choices across sessions, even when this session is pinned.
        return { current: effort?.budget?.name ?? selected ?? workflow.budget, options: budgetOptions, locked: !!effort };
      }
      // A reply is shorthand for the exact review command we last offered.
      // A different session can replace a pending draft between prompts.
      let offered: string | undefined;
      async function present(state: State, owner: Effort, view: "message" | "status" | "full" = "message") {
        const map = state.map;
        if (state.phase !== "mapping" || !map?.pending || state.setup) {
          offered = undefined;
          return display(state, owner, view === "status" ? "status" : "message");
        }
        const { id, proposal } = map.pending;
        const name = owner.aliases.name(id);
        const full = view === "full";
        const path = !full && await owner.draftPath?.(id).catch(() => undefined);
        const link = path && "[Review full draft](<" + pathToFileURL(path).href + ">)";
        const message = [
          full ? preview(map, proposal) : draftSummary(map, proposal),
          !full && (link ? link + " · `/map full`" : "Read the full draft with `/map full`."),
          "Reply `save` to accept this draft, or tell me what to change.",
          "`/review save " + name + "` · `/review discard " + name + "`",
        ].filter(Boolean).join("\n\n");
        offered = id;
        return display({ ...state, message }, owner);
      }
      const saved = effort?.state();
      const history = saved?.conversation.slice() ?? [];
      if (saved && effort) {
        if (saved.prototype?.discussion) history.push(...saved.prototype.discussion);
        if (saved.discussion) history.push(...saved.discussion);
        if (saved.pendingPlan) history.push({ role: "user", text: saved.pendingPlan.text });
        const last = history.at(-1);
        if (last?.role === "assistant" && last.text === saved.message) history.pop();
        for (const [i, entry] of history.entries()) {
          if (entry.role === "assistant") history[i] = { ...entry, text: presentation(entry.text, saved, effort) };
        }
        history.push({ role: "assistant", text: await present(saved, effort, "status") });
      }
      return {
        models: models.map(m => ({ ...m, images: false })), commands: [...commands, ...(background ? buildCommands : []), ...skills], history,
        get model() { return effort?.model ?? model; },
        get effort() { return selection(); },
        async setEffort(value) {
          const choice = selection()?.options.find(option => option.id === value);
          if (!choice) throw new Error("Choose Standard or Generous with Workflow models.");
          if (effort && value !== effort.budget?.name) {
            throw new Error("Workflow budget is pinned. Choose a different budget in a new thread.");
          }
          selected = choice.id;
        },
        async setModel(value) {
          effort?.setModel(value);
          model = value;
        },
        async prompt({ input, images, signal, write, choose }) {
          signal.throwIfAborted();
          if (images.length) throw new Error("Wayfinder accepts text only.");
          const request = personalRequest(input, clientName);
          if (request) {
            const skill = personal.find(s => s.name === request.name);
            if (!skill) return write("That personal skill is unavailable in this session. No action taken.");
            // Keep a manual-only session resumable without dispatching a workflow command.
            effort ??= start();
            active = new AbortController();
            const turn = AbortSignal.any([signal, active.signal]);
            const tool = crypto.randomUUID();
            let done = false;
            try {
              emit({ type: "tool", id: tool, status: "running", title: "Run $" + skill.name, kind: "other" });
              const state = effort.state();
              const result = await skill.run({
                args: request.args, cwd, model: effort.model, snapshot: personalContext(state),
                verifiedOrigin: state.prototype?.verified ? state.prototype.verifiedOrigin : undefined,
                signal: turn, authorize: authorizeCommand, choose,
              });
              turn.throwIfAborted();
              write(result);
              done = true;
              return;
            } finally {
              active = undefined;
              emit({ type: "tool", id: tool, status: done ? "completed" : turn.aborted ? "cancelled" : "failed" });
            }
          }
          effort ??= start();
          const current = effort.state();
          const upgrade = /^\/upgrade(?:\s+(\S+))?$/.exec(input.trim());
          if (upgrade) {
            if (current.phase !== "new") {
              return write("This session stays pinned. In a fresh session in the same checkout, send `/upgrade " + id + "`.");
            }
            if (!upgrade[1] || !effort.upgrade) return write("Use `/upgrade <source session ID>`. Find the ID with `/ids` in the original session.");
            const copy = await effort.upgrade(upgrade[1]);
            signal.throwIfAborted();
            if (copy.phase !== "approval") return write(await present(copy, effort));
            const count = copy.tickets!.length;
            const decisions = copy.map?.decisions.length;
            return write([
              "Staged **" + copy.spec!.title + "** for review on this release.",
              decisions && decisions + (decisions === 1 ? " decision" : " decisions") + " and " + count +
                (count === 1 ? " ticket" : " tickets") + " carried over.",
              copy.recoveredHead && copy.route === "wayfinder" && remainingWork(copy),
              "The original session is unchanged. No build was authorized.",
              ...workerBudget(effort, copy),
              ...artifactAccess(effort, copy),
              !copy.recoveredHead && notesFor(copy).length && "An approved build will prepare the project documents on a new branch.",
              "\n\nUse `/status` to inspect the proposal or `/implement` to review the choices.",
            ].filter(Boolean).join(" "));
          }
          if (input.trim() === "/ids") return write("Session `" + id + "`\n\n" + identifiers(current, effort));
          if (input.trim() === "/sources") {
            const findings = current.sourceFindings?.map(({ kind, text, unresolved }) => kind === "partial"
              ? ["**Partial finding**", text, "**Still unresolved**", unresolved.map(q => "- " + q).join("\n")].join("\n\n")
              : text);
            return write(findings?.join("\n\n---\n\n") || "No external interview findings saved. Mapped research is available through /tickets.");
          }
          if (input.trim() === "/access") {
            const sources = effort.access ?? [];
            return write([
              "Model selection · " + effort.model,
              ...workerBudget(effort, current),
              ...artifactAccess(effort),
              ...(effort.prepare ? ["Worktree preparation · `" + JSON.stringify(effort.prepare) + "`"] : []),
              ...(effort.quickCheck ? ["Intermediate check · `" + JSON.stringify(effort.quickCheck) + "`"] : []),
              (effort.quickCheck ? "Final check · `" : "Project check · `") + JSON.stringify(effort.check) + "`",
              ...workerChecks(effort),
              "Scouts can inspect project files before the first Git commit. They cannot edit files or run a shell.",
              ...(effort.shell ? ["The main conversation can run Bash under the client’s permission policy. Background commands stop when this provider session closes."] : []),
              ...(effort.hostTools ? ["The conversation can discover and call the host’s tools, including writes. The host controls each call. Scouts have read-only access."] : []),
              sources.length ? "Additional read access" : "No external sources configured.",
              ...sources.map(source => "- **" + source.id + "** · " + source.description),
            ].join("\n\n"));
          }
          if (input.trim() === "/map" && current.map && current.phase !== "mapping") {
            return write([overview(current.map), sources(current, effort)].filter(Boolean).join("\n\n"));
          }
          if (input.trim() === "/docs") return write(showNotes(notesFor(current)) || "No terms or decisions recorded yet.");
          if (/^\/proposal(?:\s|$)/.test(input.trim())) {
            if (!hasProposal(current)) return write("No proposal available for review.");
            const part = input.trim().slice("/proposal".length).trim();
            return write(proposalView(current, part) + "\n\nRevision `" + effort.aliases.name(current.revision) +
              "` · Use `/status` for approval options or `/ids` for exact identifiers.");
          }
          if (input.trim() === "/spec") {
            const spec = effort.tickets.readSpec();
            return write(spec ? scope(spec, [], true) : "No published spec yet.");
          }
          if (input.trim() === "/ticket" || (current.phase !== "new" && input.trim().startsWith("/ticket "))) {
            return write("Use `/ticket <reference>` in a new effort. Find available references in `/tickets`.");
          }
          if (input.trim() === "/tickets") {
            const { tickets: store, aliases } = effort;
            const tickets = store.list();
            if (!tickets.length) return write("No saved tickets yet.");
            const lines = tickets.map(t => {
              const entry = ["- " + t.title, t.status, savedVerification(t), "`/tickets " + t.kind + " " + t.id + "`"]
                .filter(Boolean).join(" · ");
              if (t.kind !== "delivery" || t.status !== "open" || t.verification || t.dependsOn.length) return entry;
              return store.readAssignment(t.reference)
                ? entry + " · In a new effort use `/ticket " + aliases.name(t.reference) + "`" : entry;
            });
            if (current.phase === "planned" && current.evidence?.length) {
              lines.push("", "Build these tickets here to keep access to the approved prototypes.");
            }
            return write(lines.join("\n"));
          }
          if (input.trim() === "/checks") {
            return write(current.diagnostics ?? current.repair?.diagnostic ??
              (hasCurrentCheck(current) ? current.checks : undefined) ??
              "No check output available for the current change.");
          }
          const note = /^\/research(?:\s+(.+))?$/.exec(input.trim());
          if (note) {
            if (!note[1]) {
              const notes = effort.researchIndex?.() ?? [];
              if (!notes.length) return write("No research notes saved yet.");
              return write(notes.map(({ id, title, path, draft }) => {
                const name = label(title, 100).replace(/[\\[\]]/g, "\\$&");
                const link = path ? "[" + name + "](<" + pathToFileURL(path).href + ">)" : name;
                return "- " + link + (draft ? " (in progress)" : "") + " · `/research " + id + "`";
              }).join("\n"));
            }
            try {
              const markdown = await effort.readResearch?.(note[1]);
              return write(markdown ?? "No research note for that ticket. See `/tickets`.");
            } catch {
              return write("The research note is unavailable. The ticket still has the answer and sources.");
            }
          }
          const match = /^\/tickets (decision|delivery) (.+)$/.exec(input.trim());
          if (match) {
            const t = effort.tickets.read(match[1] === "decision" ? "decision" : "delivery", match[2]);
            if (!t) return write("No such ticket. Use `/tickets` to list saved tickets.");
            return write(["## " + t.title + " · " + t.status, savedVerification(t), t.body,
              t.dependsOn.length && "Depends on " + t.dependsOn.join(", "),
              ...(t.kind === "decision" ? [t.answer, ...(t.citations ?? []),
                t.researchRef && "Read the research note with `/research " + t.id + "`."] : [t.commit && shortCommit(t.commit)]),
              sources(current, effort, t)].filter(Boolean).join("\n\n"));
          }
          if (input.trim() === "/reviews") {
            return write(current.reviews?.map(r => `Reviewed commit \`${shortCommit(r.head)}\`\n\n${report(r)}`)
              .join("\n\n---\n\n") || "No completed reviews yet.");
          }
          const action = input.trim();
          if (action === "/map full") {
            if (current.phase !== "mapping" || !current.map?.pending) return write("No pending draft. Use `/map` to inspect the map.");
            return write(await present(current, effort, "full"));
          }
          if (current.phase === "mapping" && current.map?.pending && (action === "/map" || action === "/resume")) {
            return write(await present(current, effort));
          }
          const control = /^\/(pause|stop)$/.exec(action)?.[1] ??
            (build.session.running && /^(pause|stop) (?:the )?build[.!]?$/i.exec(action)?.[1].toLowerCase());
          if (control) {
            if (!build.session.running) return write("No build is running in this session.");
            if (control === "pause") {
              build.session.pause();
              return write(build.status(current));
            }
            await build.session.stop();
            return write("Build stopped. Use `/status` to inspect the checkpoint or `/resume` to continue.");
          }
          // Inspection above never competes for the effort's single writer.
          if (build.session.running) {
            const ask = effort.discussBuild;
            if (!action || action.startsWith("/") || !ask) return write(build.status(current));
            active = new AbortController();
            const request = AbortSignal.any([signal, active.signal]);
            let answer: string | void;
            try {
              answer = await ask(action, build.workers, build.steps.values(), request);
            } catch {
              answer = "I couldn’t answer that. " + build.status(effort.state());
            } finally { active = undefined; }
            // The build reports its own outcome if it finishes mid-reply.
            if (request.aborted || effort.discussBuild !== ask) return;
            return write(answer ?? build.status(effort.state()));
          }
          // A copied plan or a request to reopen the choices has no authority.
          // Present the same revision-bound form as an interactive proposal.
          let command: Command | { type: "review"; state: State } | undefined;
          const copy = /^\/fork-(map|plan)(?:\s+(\S+))?$/.exec(input.trim());
          if (copy) {
            const [, kind, source] = copy;
            if (!source) return write("Use `/fork-" + kind + " <session ID>` in a fresh session in the same checkout.");
            const fork = kind === "map" ? effort.forkMap : effort.forkPlan;
            if (current.phase !== "new" || !fork) return write("Copy a " + kind + " into a new effort only.");
            const state = await fork(source);
            signal.throwIfAborted();
            if (kind === "map") return write(await present(state, effort));
            command = { type: "review", state };
          } else if ((input.trim() === "/build" || input.trim() === "/implement") && choose &&
              !current.setup && current.revision && (current.phase === "approval" || current.phase === "planned")) {
            command = { type: "review", state: current };
          } else if (current.phase === "mapping" && /^save(?: it| and continue)?[.!]?$/i.test(action)) {
            if (!current.map?.pending) return write("No pending draft. Use `/map` to inspect the map.");
            if (current.map.pending.id !== offered) return write("The draft changed. Use `/map` to review it before saving.");
            command = { type: "say", text: "/review save " + offered };
          } else command = parse(action, current, effort.aliases);
          if (!command) {
            if (input.trim() !== "/status") return write("No action taken. Use `/status` for the current choices.");
            return write(await present(current, effort, "status"));
          }
          active = new AbortController();
          const turn = AbortSignal.any([signal, active.signal]);
          try {
            const owner = effort;
            const run = (request: Command) => {
              const delivery = request.type === "approve" && request.build || request.type === "resume";
              const lifetime = background && delivery ? owner.execution?.build : undefined;
              return build.session.run(lifetime ?? "foreground", turn,
                (signal, control) => owner.turn(request, signal, control));
            };
            const launched = () => write("Building in the background. Ask for progress, use `/pause` to finish current work or `/stop` to interrupt it.");
            let next = command.type === "review" ? command.state : await run(command);
            if (!next) return launched();
            turn.throwIfAborted();
            if (next.setup && next.setup.kind !== "needsCommit" && choose) {
              const choice = await choose(next.message, [
                { value: "later", label: "Not now" },
                { value: "initialize", label: "Create empty first commit" },
              ]);
              turn.throwIfAborted();
              if (choice !== "initialize") return write("Git setup deferred. Use `/resume` when you’re ready.");
              next = await effort.turn({ type: "initialize", id: next.setup.id }, turn);
              turn.throwIfAborted();
            }
            if (next.discussion && (command.type === "say" || current.phase === "interviewing")) {
              return write(next.discussion[1].text);
            }
            if (choose && command.type === "say" && canResumeVerification(next)) {
              const choice = await choose(
                "Continue verification at `" + shortCommit(next.head!) + "`? I’ll rerun the full check and continue the approved review and any remaining fixes.",
                [{ value: "keep", label: "Keep paused" }, { value: "resume", label: "Continue verification" }]);
              turn.throwIfAborted();
              if (choice !== "resume") return write(verificationPaused);
              next = await run({ type: "resume" });
              if (!next) return launched();
              turn.throwIfAborted();
            }
            if (next.phase === "testing" && next.testingId && choose) {
              const choice = await choose(next.message, [
                { value: "discuss", label: "Keep discussing" },
                { value: "confirm", label: "Agree and draft tickets" },
              ]);
              turn.throwIfAborted();
              if (choice !== "confirm") {
                return write("Suggest changes or review the proposed tests with `/status`.");
              }
              next = await effort.turn({ type: "confirmTesting", id: next.testingId }, turn);
              turn.throwIfAborted();
            }
            const revision = next.revision;
            if (next.phase === "planned" && command.type === "approve") return write(savedPlan(next, effort, !!choose));
            if (choose && revision && (next.phase === "approval" || next.phase === "planned")) {
              const saved = next.phase === "planned";
              const recovered = pendingRecovery(next);
              const partial = recovered && next.route === "wayfinder";
              const options = recovered ? [{ value: "keep", label: "Keep paused" }]
                : saved ? [{ value: "keep", label: "Keep the saved plan" }] : [
                { value: "revise", label: "Keep discussing" },
                { value: "plan", label: next.decision ? "Save answer and pause" : "Approve without building" },
              ];
              const choice = await choose(display(next, effort, "form"), [...options,
                { value: "build", label: partial ? "Continue remaining tickets" : recovered ? "Continue verification" : buildLabel(next) }]);
              turn.throwIfAborted();
              if (recovered && choice !== "build") return write(partial ? buildPaused : verificationPaused);
              if (choice !== "build" && (saved || choice !== "plan")) {
                return write((saved ? "Plan unchanged. " : "You can suggest changes. ") + reopenApproval);
              }
              next = await run({ type: "approve", revision, build: choice === "build" });
              if (!next) return launched();
              turn.throwIfAborted();
              if (next.phase === "planned") return write(savedPlan(next, effort, true));
            }
            const showSources = input.trim() === "/map" && next.phase === "mapping" && !next.map?.pending;
            // A stale command or /back can leave the same draft pending. Preserve
            // the workflow's explanation instead of presenting it as a new offer.
            const unchanged = next.map?.pending && next.map.pending.id === current.map?.pending?.id;
            const message = unchanged && action.startsWith("/") ? display(next, effort) : await present(next, effort);
            return write([message, showSources && sources(next, effort)].filter(Boolean).join("\n\n"));
          } catch (error) {
            if (error instanceof TicketUnavailable) return write(error.message);
            const demo = effort.state().prototype;
            if (demo && !demo.artifact && error instanceof Error && !turn.aborted) {
              throw new Error(error.message + " The prototype brief is saved. Use /resume to retry or /back to leave the demo.", { cause: error });
            }
            if (error instanceof Error && error.message === "Wall time exhausted." && effort.state().phase === "mapping") {
              throw new Error("Planning timed out. Use /resume to continue from the last checkpoint.", { cause: error });
            }
            throw error;
          } finally { active = undefined; }
        },
        abort(scope) {
          active?.abort();
          if (scope?.background !== false) {
            effort?.abortResearch?.();
            return build.session.stop();
          }
        },
        async close() {
          active?.abort();
          await build.session.stop();
          await effort?.close();
        },
      };
    },
  };
}
