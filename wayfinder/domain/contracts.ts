import { arr, bool, compile, int, lit, obj, oneOf, opt, str, union, type Schema, type Static } from "@earendil-works/pi-schema";
import { note, withdrawal } from "./documents.ts";
import * as planning from "./planning.ts";
import * as prototypes from "./prototypes.ts";

const text = str({ minLength: 1 });
const clarifications = opt(arr(obj({ question: text, answer: text })));
const conversation = arr(obj({ role: oneOf(["user", "assistant"]), text }), { minItems: 1 });
const seam = obj({ seam: text, catches: text, misses: text });
const testing = arr(seam, { minItems: 1 });
const spec = obj({ title: text, body: text, testing });
const intake = { kind: oneOf(["question", "explain", "present", "ticket", "small", "spec", "reslice", "wayfinder", "prototype-logic", "prototype-ui"]), text };
const ticketFields = { id: text, title: text, body: text, dependsOn: arr(text) };
const ordinaryTicket = obj(ticketFields);
const verification = oneOf(["deferred", "integrate"]);
export type Ticket = Static<typeof ordinaryTicket> & { verification?: Static<typeof verification> };
// Strict providers require every property of each alternative. Ordinary tickets omit verification.
const ticket: Schema<Ticket> = union([ordinaryTicket, obj({ verification, ...ticketFields })]);
const prototypeEvidence = obj({
  kind: oneOf(["logic", "ui"]), artifact: text, commit: text, brief: text, report: text, verdict: text, questionId: opt(text),
});
export type PrototypeEvidence = Static<typeof prototypeEvidence>;
const verdictId = int({ minimum: 1 });
const priorVerdict = obj({ id: verdictId, brief: text, verdict: text });

// Numbers refer only to this interview's snapshot. Mapped answers are
// reopened on the map. The interviewer needs no access to prior artifacts.
export function priorVerdicts(evidence: readonly PrototypeEvidence[] = []) {
  const priorVerdicts = evidence.filter(e => !e.questionId)
    .map(({ brief, verdict }, i) => ({ id: i + 1, brief, verdict }));
  return priorVerdicts.length ? { priorVerdicts } : {};
}

function validateSupersession(prior: readonly Static<typeof priorVerdict>[] = [], ids: readonly number[]) {
  if (new Set(ids).size !== ids.length || ids.some(id => !prior.some(v => v.id === id))) {
    throw new Error("Choose distinct prototype decisions from the current interview.");
  }
}

export function retainedEvidence(evidence: readonly PrototypeEvidence[] = [], supersede: readonly number[] = []) {
  validateSupersession(priorVerdicts(evidence).priorVerdicts, supersede);
  let id = 0;
  return evidence.filter(e => e.questionId || !supersede.includes(++id));
}

const supporting = {
  evidence: opt(arr(prototypeEvidence)),
  references: opt(arr(obj({ title: text, citations: arr(text), assumption: opt(text) }))),
  approvedNotes: opt(arr(note)),
  decisions: opt(arr(obj({ id: text, title: text, kind: oneOf(["answer", "assumption", "exclude"]), exclusion: opt(text) }))),
};
const approved = obj({ revision: text, build: lit(true) });
const integrated = obj({ id: text, commit: text, worker: opt(obj({ base: text, commit: text })) });
const review = {
  base: text, head: text, diff: text, focus: opt(arr(text, { minItems: 1 })),
  verifiedCommits: arr(integrated), deferredCommits: opt(arr(integrated)),
};
const standard = obj({ path: text, text });

export const inputs = {
  ...planning.inputs, ...prototypes.inputs,
  scout: obj({ slot: lit("scout"), question: text, source: opt(text) }),
  discuss: obj({
    slot: lit("discuss"), situation: oneOf(["clarification", "progress", "review", "map", "prototype", "live"]),
    conversation, context: text,
  }),
  interview: obj({
    slot: lit("interview"), conversation, agreement: opt(text), hasMap: opt(bool()),
    plan: opt(oneOf(["testing", "approval", "planned"])),
    prototype: opt(prototypes.activePrototype), priorVerdicts: opt(arr(priorVerdict)), approvedNotes: supporting.approvedNotes,
  }),
  spec: obj({ slot: lit("spec"), conversation, agreement: text, decisions: supporting.decisions, evidence: supporting.evidence, approvedNotes: supporting.approvedNotes }),
  slice: obj({ slot: lit("slice"), conversation, spec, previous: opt(arr(ticket)), ...supporting }),
  implement: obj({ slot: lit("implement"), spec, ticket, parent: text, approved, clarifications,
    tickets: opt(arr(ticket, { minItems: 1 })),
    recovery: opt(union([
      obj({ kind: lit("merge"), diagnostic: text, candidate: text, base: text }),
      obj({ kind: lit("check"), diagnostic: text }),
    ])),
    correction: opt(oneOf(["required", "advisory"])), conversation: opt(conversation), ...supporting }),
  specReview: obj({ slot: lit("specReview"), ...review, spec, tickets: arr(ticket, { minItems: 1 }),
    standaloneTicket: opt(lit(true)), checks: text, approved, clarifications, ...supporting }),
  standardsReview: obj({ slot: lit("standardsReview"), ...review, standards: arr(standard) }),
};
// Only a worker weighing suggestions can finish without supplying a candidate.
export const candidateSchema = obj({ kind: oneOf(["candidate", "question", "blocked"]), text });
export const schemas = {
  ...planning.schemas, ...prototypes.schemas,
  scout: obj({ kind: oneOf(["found", "partial", "blocked"]), text, unresolved: arr(text) }),
  discuss: obj({ kind: oneOf(["explain", "present", "answer", "revise", "leave"]), text }),
  interview: obj({ ...intake, testing: opt(arr(seam)), verdict: opt(str()), supersede: opt(arr(verdictId)),
    notes: opt(arr(note)), withdraw: opt(arr(withdrawal)) }),
  spec,
  slice: obj({ tickets: arr(ticket, { minItems: 1 }) }),
  implement: obj({ kind: oneOf(["candidate", "question", "blocked", "unchanged"]), text }),
  specReview: obj({
    findings: arr(obj({
      requirementQuote: str({ minLength: 1, description: "Verbatim excerpt from one approved requirement, test or clarification answer." }),
      detail: str({ minLength: 1, description: "Identify the affected behavior and explain how the change conflicts with the quoted requirement." }),
    })),
    summary: text, question: str(),
  }),
  standardsReview: obj({
    findings: arr(obj({
      standardPath: str({ minLength: 1, description: "Exact base-tree path of the document that contains the rule." }),
      ruleQuote: str({ minLength: 1, description: "Verbatim excerpt from that document, preserving Markdown and whitespace." }),
      detail: str({ minLength: 1, description: "Identify the changed file and hunk and explain how it violates the rule." }),
    })),
    observations: arr(text), summary: text,
  }),
};

export type Slot = keyof typeof schemas;
export type Job = Static<(typeof inputs)[Slot]>;
export type Output<S extends Slot> = Static<(typeof schemas)[S]>;
export type Message = Static<typeof conversation>[number];
export type BuildApproval = Static<typeof approved>;
export type Spec = Static<typeof spec>;
export type Standard = Static<typeof standard>;

export function validateScout({ kind, text, unresolved }: Output<"scout">) {
  if (!text.trim()) throw new Error("A scout must give its finding or the reason it was blocked.");
  if (kind === "partial") {
    if (!unresolved.length || unresolved.some(question => !question.trim())) {
      throw new Error("A partial finding must name the questions still open.");
    }
  } else if (unresolved.length) {
    throw new Error("Only partial findings can carry unresolved questions.");
  }
}

type Discussion = Static<typeof inputs.discuss>;
function discussionKinds(situation: Discussion["situation"]): Output<"discuss">["kind"][] {
  const extra = { clarification: ["answer"], map: ["revise"], prototype: ["leave"], progress: [], review: [], live: [] } as const;
  return ["explain", "present", ...extra[situation]];
}

export function discussionSchema(situation: Discussion["situation"]) {
  return obj({ kind: oneOf(discussionKinds(situation)), text });
}

export function validateDiscussion(job: Discussion, answer: Output<"discuss">) {
  if (!discussionKinds(job.situation).includes(answer.kind) || !answer.text.trim()) {
    throw new Error("Invalid discussion response for " + job.situation + ".");
  }
}

// Strict providers require every property. Only an active demo can supply a verdict.
export function interviewSchema(demo: boolean, hasNotes = false, prior: readonly Static<typeof priorVerdict>[] = []) {
  const fields = { ...intake, testing: arr(seam), notes: arr(note) };
  const notes = hasNotes ? { ...fields, withdraw: arr(withdrawal) } : fields;
  const schema = prior.length ? { ...notes, supersede: arr(oneOf(prior.map(v => v.id))) } : notes;
  return demo ? obj({ ...schema, verdict: str() }) : obj(schema);
}

export function validateInterview(job: Extract<Job, { slot: "interview" }>, answer: Output<"interview">) {
  const { kind, verdict } = answer;
  if ((kind === "explain" || kind === "present") && !job.plan) throw new Error("An explanation requires a proposed or saved plan.");
  if (kind === "reslice" && job.plan !== "approval" && job.plan !== "planned") throw new Error("No tickets to revise.");
  const replacement = kind === "prototype-logic" || kind === "prototype-ui";
  if (verdict?.trim() && (!job.prototype || replacement)) throw new Error("No current prototype to settle.");
  if (job.prototype && !replacement && kind !== "question" && !verdict?.trim()) {
    throw new Error("A prototype needs a decision before planning can continue.");
  }
  if (answer.supersede?.length) {
    if (!["spec", "ticket", "small"].includes(kind) && !(["question", "wayfinder"].includes(kind) && verdict?.trim())) {
      throw new Error("Only a revised agreement or a new verdict can supersede a prototype decision.");
    }
    validateSupersession(job.priorVerdicts, answer.supersede);
  }
  if (answer.withdraw?.length && !job.approvedNotes?.length) throw new Error("No domain notes to withdraw.");
  if ((answer.notes?.length || answer.withdraw?.length) && (["explain", "present", "reslice"].includes(kind) || (job.prototype && !verdict?.trim()))) {
    throw new Error("This route cannot change domain notes.");
  }
  if ((kind === "small" || kind === "ticket") && !answer.testing?.length) throw new Error("Propose how to test the assignment.");
}

export function validateGrill(job: Extract<Job, { slot: "grill" }>, answer: Output<"grill">) {
  if (answer.notes?.length && answer.kind !== "answer") throw new Error("Only a map answer can propose domain notes.");
  if (answer.kind === "prototype-logic" || answer.kind === "prototype-ui") {
    if (!job.prototype && job.question.kind !== "grilling") throw new Error("A demo needs an open design decision.");
    if (job.conversation.at(-1)?.role !== "user" || answer.followUp.length || !answer.text.trim()) {
      throw new Error("A demo needs a human request, a brief and no follow-up decisions.");
    }
  }
  if (answer.kind === "pause") {
    if (job.conversation.at(-1)?.role !== "user") throw new Error("Pausing an interview needs a human response.");
    if (answer.followUp.length || !answer.text.trim()) throw new Error("A pause needs progress text and no follow-up decisions.");
  }
}

export function isReview(slot: Slot) {
  return slot === "specReview" || slot === "standardsReview";
}

export function validateSpecReview(job: Extract<Job, { slot: "specReview" }>, { findings }: Output<"specReview">) {
  // A standalone ticket carries its parent for context. Approval covers the
  // ticket and applicable tests, without committing to sibling deliverables.
  const requirements = [
    ...(job.standaloneTicket ? [] : [job.spec.body]),
    ...job.tickets.map(ticket => ticket.body),
    ...job.spec.testing.flatMap(test => [test.seam, test.catches]),
    ...(job.clarifications ?? []).map(item => item.answer),
  ];
  for (const { requirementQuote, detail } of findings) {
    if (!requirementQuote.trim() || !requirements.some(text => text.includes(requirementQuote))) {
      throw new Error("A spec finding must quote an approved requirement, test or clarification answer verbatim.");
    }
    if (!detail.trim()) throw new Error("A spec finding must explain the discrepancy.");
  }
}

// A citation establishes provenance. Judging whether the diff violates the rule belongs to the reviewer.
export function validateStandards(standards: Standard[], findings: Output<"standardsReview">["findings"]) {
  for (const { standardPath, ruleQuote } of findings) {
    if (!ruleQuote.trim() || !standards.some(source => source.path === standardPath && source.text.includes(ruleQuote))) {
      throw new Error("The reviewer could not substantiate a finding. Its rule must appear verbatim in a standards file supplied to or read by this reviewer.");
    }
  }
}

// Records from another release must satisfy the same contracts as new drafts.
export function validateSavedPlan(spec: Spec, tickets: Ticket[]) {
  if (!compile(schemas.spec).check(spec) || !compile(schemas.slice).check({ tickets })) {
    throw new Error("The saved specification or tickets do not match this release.");
  }
  validateTickets(tickets);
}

// The tracker is local to this effort. An unknown blocker is as unusable as a cycle.
export function validateTickets(tickets: Ticket[]) {
  const ids = new Set(tickets.map(t => t.id));
  if (ids.size !== tickets.length || tickets.some(t => !t.id.trim() || t.dependsOn.some(id => !ids.has(id)))) {
    throw new Error("Duplicate or missing ticket reference.");
  }
  const done = new Set<string>();
  while (done.size < ids.size) {
    const ready = tickets.find(t => !done.has(t.id) && t.dependsOn.every(id => done.has(id)));
    if (!ready) throw new Error("Cyclic ticket dependencies.");
    done.add(ready.id);
  }
  const deferred = tickets.filter(t => t.verification === "deferred");
  const checks = tickets.filter(t => t.verification === "integrate");
  if (!deferred.length && !checks.length) return;
  // With a single edit, the batch and the final tree would be identical.
  if (deferred.length < 2 || checks.length !== 1) {
    throw new Error("A deferred plan needs at least two deferred edits and exactly one final integrate-and-verify ticket.");
  }
  const [final] = checks;
  const direct = new Set(final.dependsOn);
  if (deferred.some(t => !direct.has(t.id))) {
    throw new Error("The integrate-and-verify ticket must depend directly on every deferred edit.");
  }
  const special = new Set([...deferred, final].map(t => t.id));
  if (tickets.some(t => !t.verification && t.dependsOn.some(id => special.has(id)))) {
    throw new Error("Checked tickets must run before deferred edits and final verification.");
  }
  // In an acyclic graph every path ends at a ticket with no dependents.
  // Making verification the only such ticket puts all work in its scope.
  const blockers = new Set(tickets.flatMap(t => t.dependsOn));
  if (tickets.some(t => t !== final && !blockers.has(t.id))) {
    throw new Error("The integrate-and-verify ticket must depend directly or indirectly on all work.");
  }
}
