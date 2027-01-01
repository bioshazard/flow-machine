import type { Note } from "../domain/documents.ts";
import type { Job, Message, Output, PrototypeEvidence, Spec, Standard, Ticket } from "../domain/contracts.ts";
import type { Decision, Planning, Question, ReadPlanningTicket } from "../domain/planning.ts";
import type { Review } from "../domain/delivery.ts";
export type { Job, Message, Review, Spec, Ticket };

// Scoped by the host to one project. Only the host resolves opaque references.
export interface ObjectStore {
  put(markdown: string): string | Promise<string>;
  get(ref: string): string | Promise<string>;
  localPath?(ref: string): string | undefined;
}

// Only the host knows the source location. The worker can inspect pinned
// data or materialize it inside its own isolated checkout.
export type ArtifactInfo = {
  readonly id: string; readonly ticket: string; readonly digest: string;
  readonly files: number; readonly bytes: number;
};
export type ArtifactGrant = ArtifactInfo & {
  read(path?: string, offset?: number): string;
  copy(cwd: string, destination: string, signal: AbortSignal): Promise<void>;
};

export type TicketRecord = Ticket & (
  | { kind: "decision"; method: Question["kind"]; status: "open" | "resolved" | "assumed" | "excluded";
      answer?: string; citations?: string[]; researchRef?: string }
  | { kind: "delivery"; status: "open" | "integrated" | "resolved"; reference: string; commit?: string }
);
export type TicketKind = TicketRecord["kind"];
export type AssignmentContext = { notes?: Note[]; decisions?: SettledDecision[] };
export type Assignment = { spec: Spec; ticket: Ticket; revision: string; base: string; context?: AssignmentContext };

// One project and effort per store. The caller never chooses a namespace.
export interface TicketStore {
  readSpec(): Spec | undefined;
  saveSpec(spec: Spec): void;
  reference(revision: string, ticket: Ticket): string;
  savePlan(plan: Omit<Assignment, "ticket">, ready: string[]): void;
  readAssignment(reference: string): Assignment | undefined;
  list(): TicketRecord[];
  read(kind: TicketKind, id: string): TicketRecord | undefined;
  create(record: TicketRecord): void;
  update(record: TicketRecord): void;
  delete(kind: TicketKind, id: string): void;
  transaction(write: () => void): void;
}

// Only a completed, failing check warrants debugging. Timeouts, preparation
// failures and checkout integrity errors must not authorize a new edit.
export class CommandFailure extends Error {
  constructor(message: string, readonly summary?: string) { super(message); }
}
export class CheckInterrupted extends CommandFailure {
  constructor(readonly reason: "io" | "timeout", message: string, summary: string) { super(message, summary); }
}
export class ReworkRequired extends CommandFailure {}
export class CheckFailure extends ReworkRequired {}
// The full check passed, but this immutable change cannot be reviewed
// with the configured adapter. Rechecking cannot change that result.
export class ReviewBlocked extends Error {
  constructor(readonly reason: "diff" | "binary" | "standards" | "empty", readonly checks: string, message: string) {
    super(message);
  }
}
export class MergeRequired extends ReworkRequired {
  constructor(readonly tree: string, message: string) { super(message); }
}

// The host selects the pinned tree. A reviewer supplies only a path within it.
export type ReadReviewFile = (axis: "standardsReview" | "specReview", path?: string) => Promise<string>;

export type Baseline = "ready" | "uninitialized" | "unborn" | "needsCommit";
export interface Integration {
  baseline(): Promise<Baseline>;
  initialize(expected: "uninitialized" | "unborn"): Promise<void>;
  base(): Promise<string>;
  head(): Promise<string | undefined>;
  // A returned path list limits staging to those files. An empty list keeps the parent.
  // Deferred edits still produce pinned commits. The caller owns the decision
  // to wait for the combined check. They cannot supply a review snapshot.
  prepare(parent: string, title: string, edit: (cwd: string, snapshot?: () => Promise<string>) => Promise<void | readonly string[]>, signal: AbortSignal, verification?: "deferred"): Promise<string>;
  combine(parent: string, candidate: string, head: string, signal: AbortSignal, verification?: "deferred"): Promise<string>;
  resolve(head: string, tree: string, title: string, edit: (cwd: string) => Promise<void>, signal: AbortSignal, verification?: "deferred"): Promise<string>;
  verifyChild(parent: string, candidate: string): Promise<void>;
  advance(parent: string, candidate: string, first: boolean): Promise<void>;
  prune(keep: string[]): Promise<void>;
  inspect(base: string, head: string, signal: AbortSignal): Promise<{
    diff: string; checks: string; standards: Standard[]; readReviewFile?: ReadReviewFile;
  }>;
}

export type Command =
  | { type: "initialize"; id: string }
  | { type: "say"; text: string }
  | { type: "ticket"; reference: string }
  | { type: "confirmTesting"; id: string }
  | { type: "approve"; revision: string; build: boolean }
  | { type: "back" }
  | { type: "verify"; origin: string }
  | { type: "resume" };

type Origin = { worker?: { base: string; commit: string } };
export type Candidate = { id: string; parent: string; candidate: string } & Origin;
export type Prototype = {
  kind: "logic" | "ui"; brief: string;
  discussion?: Message[];
  artifact?: string; commit?: string; report?: string; instructions?: string; verified?: true; verifiedOrigin?: string;
};
type Discussion = [question: Message, answer: Message];
export type State = {
  setup?: { kind: "needsCommit" } | { kind: "uninitialized" | "unborn"; id: string };
  phase: "new" | "assigning" | "interviewing" | "question" | "prototyping" | "prototype" | "mapping" | "mapped"
    | "drafting" | "testing" | "slicing" | "approval" | "planned" | "working" | "decision" | "blocked" | "delivered";
  route?: Exclude<Output<"interview">["kind"], "question" | "explain" | "present" | "prototype-logic" | "prototype-ui" | "reslice">;
  prototype?: Prototype;
  // First public message the suspended planning conversation has not seen.
  resumeFrom?: number;
  map?: Planning;
  notes?: Note[];
  documentation?: string;
  evidence?: PrototypeEvidence[];
  // For operator inspection only. Never inject old findings as current instructions.
  sourceFindings?: Output<"scout">[];
  agreement?: string;
  testingId?: string;
  source?: { reference: string; revision: string; context?: AssignmentContext };
  pendingPlan?: { phase: "testing" | "approval" | "planned"; id: string; text: string; discussion?: Discussion };
  discussion?: Discussion;
  previous?: { spec: Spec; tickets: Ticket[]; base: string };
  change?: string;
  conversation: Message[];
  message: string;
  revision?: string;
  spec?: Spec;
  tickets?: Ticket[];
  approved?: { revision: string; build: boolean };
  base?: string;
  recoveredHead?: string;
  head?: string;
  integrated: ({ id: string; commit: string } & Origin)[];
  prepared?: Candidate[];
  intent?: Candidate | { restore: true; parent: string; candidate: string; id?: never }
    | { documentation: true; parent: string; candidate: string; id?: never };
  fix?: Ticket;
  repair?: { head: string; diagnostic: string };
  repaired?: true;
  corrected?: true;
  decision?: { question: string; ticketId?: string };
  clarifications?: { question: string; answer: string }[];
  checks?: string;
  reviewBlock?: ReviewBlocked["reason"];
  diagnostics?: string;
  reviews?: Review[];
  unresolved?: string[];
};

export type SettledDecision = Decision & { question: string; blockedBy: string[] };
type DecisionDetail = SettledDecision & { research?: string };
export type ReadDecision = (id: string) => DecisionDetail | Promise<DecisionDetail>;
// Only the executor interprets these bytes. The workflow decides which exchanges to keep.
type PlanningExchange = { history?: string; resumeFrom?: number; stage?(next: string): void };
export type Invocation = {
  reviewChange?: () => Promise<Review>;
  planning?: PlanningExchange; onSource?(report: Output<"scout">): void; readReviewFile?: ReadReviewFile; cwd?: string; readDecision?: ReadDecision; readPlanningTicket?: ReadPlanningTicket;
};
export type Invoke = <J extends Job>(job: J, options?: Invocation) => Promise<Output<J["slot"]>>;
export type Worker =
  | { slot: "scout"; source?: string }
  | { slot: "research"; title: string }
  | { slot: "implement"; ticketId: string; title: string; parent: string; correction: boolean;
      continuesInterview?: true; deferred?: true; recovery?: "merge" | "check" }
  | { slot: "specReview" | "standardsReview"; head: string; focused?: boolean };
export type Outcome =
  | { status: "failed" | "cancelled" }
  | { status: "completed"; scout: Output<"scout">["kind"] }
  | { status: "completed"; research: "found" | "blocked" | "handoff" }
  | { status: "completed"; unchanged: string }
  | { status: "completed"; question: string }
  | { status: "completed"; candidate: string }
  | { status: "completed"; findings: number; observations?: number };
// An observer can scope nested activity to this attempt, including parallel workers.
export type ObserveWorker = (worker: Worker) => ((outcome: Outcome) => void) & {
  within?<T>(work: () => Promise<T>): Promise<T>;
};

export type Step = "initialize" | "saveSpec" | "savePlan" | "saveMap" | "document" | "combine" | "verifyCandidate" | "integrate" | "check" | "verify";
export type ObserveStep = (step: Step) => (status: "completed" | "failed" | "cancelled") => void;

export type BuildControl = { started(): void; readonly pausing: boolean };

export type Ports = {
  build?: BuildControl;
  onStep?: ObserveStep;
  implementationWorkers: number;
  project: { root: string; effort: string };
  objects: ObjectStore;
  research: {
    start(map: Planning): void;
    collect(map: Planning): Planning;
    wait(): Promise<void>;
  };
  prepare?: string[];
  quickCheck?: string[];
  check: string[];
  invoke: Invoke;
  prototype: {
    prepare(kind: Prototype["kind"], brief: string): Promise<{ artifact: string; commit: string; report: string; instructions?: string }>;
    locate(artifact: string, kind: Prototype["kind"]): string | undefined;
    verify(artifact: string, origin: string): Promise<void>;
  };
  git: Integration;
  documents(cwd: string, notes: readonly Note[]): Promise<readonly string[]>;
  tickets: TicketStore;
  planningHistory(): string | undefined;
  save(state: State, history?: string | null): void;
  revision(value: unknown): string;
  progress(text: string): void;
  onWorker: ObserveWorker;
  signal: AbortSignal;
};

type Finish = (status: "completed" | "failed" | "cancelled", response?: unknown, report?: string) => void;
export type ToolDisplay = { title: string; input?: Readonly<Record<string, string | number | boolean>> };
export type Meter = {
  readonly promptCacheKey?: string;
  turn(tokens: number, usage?: { input: number; output: number; cacheRead: number; cacheWrite: number },
    context?: { used: number; size: number }): void;
  model(request?: unknown): Finish;
  tool(name: string, request?: unknown, display?: ToolDisplay): Finish;
};
export type ExecutionPolicy = {
  reviewChange?: () => Promise<Review>;
  limits?: { toolCalls: number; tokens: number; wallMs?: number };
  planning?: PlanningExchange;
  readReviewFile?: (path?: string) => Promise<string>;
  readDecision?: ReadDecision;
  readPlanningTicket?: ReadPlanningTicket;
  scout?: (question: string, signal: AbortSignal, source?: string) => Promise<Output<"scout">>;
  reasoning?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  project?: boolean;
  skills?: readonly { name: string; body: string }[];
};
export type Executor = (job: Job, instructions: string, model: string, cwd: string | undefined,
  signal: AbortSignal, hooks: Meter, policy?: ExecutionPolicy) => Promise<unknown>;

export type DiscussBuild = (text: string, workers: Iterable<Worker>, steps: Iterable<Step>,
  signal: AbortSignal) => Promise<string | undefined>;

type WorkerLimits = Readonly<{
  tokens: number; tokenAccounting?: "exclude-cache-reads"; toolCalls: number; wallMs: number;
}>;

// One operator session owns its processes. The host authorizes each launch.
export interface OperatorShell {
  run(input: { command: string; background?: boolean }, cwd: string, signal: AbortSignal): Promise<string>;
  stop(id: string, signal: AbortSignal): Promise<string>;
  close(): Promise<void>;
}

export interface Effort {
  readonly discussBuild?: DiscussBuild;
  readonly aliases: { name(id: string): string; resolve(name: string): string | undefined };
  readonly hostTools?: boolean;
  readonly shell?: boolean;
  readonly access?: readonly { id: string; description: string }[];
  readonly artifacts?: readonly ArtifactInfo[];
  readonly budget?: Readonly<{
    name: string; implementationWorkers: number; implement: WorkerLimits; smallBuild: WorkerLimits;
  }>;
  readonly tickets: Pick<TicketStore, "list" | "read" | "readSpec" | "readAssignment">;
  readonly branch: string;
  readonly prepare?: readonly string[];
  readonly quickCheck?: readonly string[];
  readonly check: readonly string[];
  model: string;
  state(): State;
  forkMap?(id: string): Promise<State>;
  forkPlan?(id: string): Promise<State>;
  upgrade?(id: string): Promise<State>;
  readResearch?(ticketId: string): Promise<string | undefined>;
  researchIndex?(): { id: string; title: string; path?: string; draft?: boolean }[];
  draftPath?(id: string): Promise<string | undefined>;
  prototypePath?(artifact: string, kind: Prototype["kind"]): string | undefined;
  readonly execution?: { build: "foreground" | "background"; research: "foreground" | "background" };
  turn(command: Command, signal?: AbortSignal, build?: BuildControl): Promise<State>;
  abortResearch?(): void;
  close(): void | Promise<void>;
  setModel(model: string): void;
}
