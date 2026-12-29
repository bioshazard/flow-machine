import { assign, fromPromise, setup } from "xstate";
import { accepted, type Item, type Review } from "../reviewer/contract.ts";
export type { Item, Review };

export type Work<A> = { artifact?: A; summary?: string; error?: string; recovered?: boolean; failure?: "failed" | "cancelled" | "exhausted" | "interrupted" };
export type Outcome = "reviewed" | "changes_requested" | "blocked" | "stale";
export type Job<A> = {
  id: string;
  revision: number;
  item: Item;
  workerId?: string;
  work?: Work<A>;
  review?: Review;
  outcome?: Outcome;
};
export type Store<A> = {
  claim(resume?: string): Job<A> | undefined;
  save(job: Job<A>): void;
  finish(job: Job<A>, outcome: Outcome): Job<A>;
};
export type Execution<A> = {
  work(item: Item, started: (id: string) => void, signal: AbortSignal): Promise<Work<A>>;
  recover(id: string): Promise<Work<A>>;
  review(item: Item, artifact: A, signal: AbortSignal): Promise<Review>;
  intact(artifact: A): Promise<boolean>;
};

export function select(items: (Item & { status: string; kind: string })[]) {
  const next = items.find(i => i.status === "active" && i.kind === "ready" && i.criteria.length);
  if (next) return { id: next.id, title: next.title, criteria: next.criteria };
}

// Checkpoint boundaries are durable facts. Never replay an uncertain write.
// An unfinished read-only review can safely run again.
export function orchestration<A>(store: Store<A>, execution: Execution<A>) {
  type JobType = Job<A>;
  return setup({
    types: {
      context: {} as { resume?: string; job?: JobType },
      input: {} as { resume?: string },
      output: {} as { job?: JobType },
    },
    actors: {
      claim: fromPromise<JobType | undefined, { resume?: string }>(async ({ input }) => store.claim(input.resume)),
      worker: fromPromise<JobType, JobType>(async ({ input, signal }) => {
        let job = input;
        const work = input.workerId
          ? await execution.recover(input.workerId)
          : await execution.work(input.item, workerId => {
            job = { ...input, workerId };
            store.save(job);
          }, signal);
        job = { ...job, work };
        store.save(job);
        return job;
      }),
      intact: fromPromise<boolean, JobType>(({ input }) => execution.intact(input.work!.artifact!)),
      reviewer: fromPromise<JobType, JobType>(async ({ input, signal }) => {
        const review = await execution.review(input.item, input.work!.artifact!, signal);
        const job = { ...input, review };
        store.save(job);
        return job;
      }),
    },
  }).createMachine({
    id: "delivery",
    context: ({ input }) => ({ resume: input.resume }),
    initial: "claiming",
    states: {
      claiming: {
        invoke: {
          src: "claim", input: ({ context }) => ({ resume: context.resume }),
          onDone: { target: "routing", actions: assign({ job: ({ event }) => event.output }) },
        },
      },
      routing: {
        always: [
          { guard: ({ context }) => !context.job || !!context.job.outcome, target: "finished" },
          { guard: ({ context }) => !context.job?.work, target: "working" },
          { guard: ({ context }) => !context.job?.work?.artifact || !!context.job.work.failure || context.job.work.error !== undefined, target: "blocked" },
          { guard: ({ context }) => !context.job?.review, target: "reviewing" },
          { guard: ({ context }) => accepted(context.job!), target: "verifying" },
          { target: "rejected" },
        ],
      },
      working: {
        invoke: {
          src: "worker", input: ({ context }) => context.job!,
          onDone: { target: "routing", actions: assign({ job: ({ event }) => event.output }) },
        },
      },
      reviewing: {
        invoke: {
          src: "reviewer", input: ({ context }) => context.job!,
          onDone: { target: "routing", actions: assign({ job: ({ event }) => event.output }) },
        },
      },
      verifying: {
        invoke: {
          src: "intact", input: ({ context }) => context.job!,
          onDone: [
            { guard: ({ event }) => event.output, target: "approved" },
            { target: "blocked", actions: assign({ job: ({ context }) => ({
              ...context.job!, work: { ...context.job!.work, error: "Reviewed artifact is missing or changed." },
            }) }) },
          ],
        },
      },
      approved: { type: "final", entry: assign({ job: ({ context }) => store.finish(context.job!, "reviewed") }) },
      rejected: { type: "final", entry: assign({ job: ({ context }) => store.finish(context.job!, "changes_requested") }) },
      blocked: { type: "final", entry: assign({ job: ({ context }) => store.finish(context.job!, "blocked") }) },
      finished: { type: "final" },
    },
    output: ({ context }) => ({ job: context.job }),
  });
}
