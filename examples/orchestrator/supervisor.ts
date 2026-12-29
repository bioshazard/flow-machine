import { assign, fromPromise, setup } from "xstate";
import { orchestration, type Execution, type Job, type Outcome, type Store } from "./machine.ts";

export type Limits = { maxItems: number; maxTokens?: number };
export type Role = "worker" | "reviewer";
export type Stop = Exclude<Outcome, "reviewed"> | "item_limit" | "token_limit" | "no_ready_item";
export type Gradient = {
  revision: number;
  count: number;
  ready: number;
  gaps: { id: number; position: number; kind: string; target: string }[];
};
export type Assessment<A> = {
  id: string;
  limits: Limits;
  tokens: Record<Role, number>;
  jobs: Job<A>[];
  gradient: Gradient;
  stop?: Stop;
};
export type Batch<A> = {
  delivery: Store<A>;
  assess(): Assessment<A>;
  finish(reason: Stop, gradient: Gradient): void;
};

export function validateLimits({ maxItems, maxTokens }: Limits) {
  for (const n of maxTokens === undefined ? [maxItems] : [maxItems, maxTokens]) {
    if (!Number.isSafeInteger(n) || n < 1) throw new Error("Limits must be positive integers.");
  }
}

// Limits govern admission of another item. Always reconcile an existing claim,
// even if its last provider turn took the batch over the token threshold.
function decide<A>(state: Assessment<A>): Stop | undefined {
  if (state.stop) return state.stop;
  validateLimits(state.limits);
  const last = state.jobs.at(-1);
  if (last && !last.outcome) return;
  if (last && last.outcome !== "reviewed") return last.outcome;
  if (state.jobs.length >= state.limits.maxItems) return "item_limit";
  const { worker, reviewer } = state.tokens;
  if (state.limits.maxTokens !== undefined && worker + reviewer >= state.limits.maxTokens) return "token_limit";
  if (!state.gradient.ready) return "no_ready_item";
}

export function supervisor<A>(batch: Batch<A>, execution: Execution<A>) {
  return setup({
    types: {
      context: {} as { state?: Assessment<A>; reason?: Stop },
      output: {} as Assessment<A> & { stop: Stop },
    },
    actors: {
      assess: fromPromise(async () => batch.assess()),
      deliver: orchestration(batch.delivery, execution),
    },
  }).createMachine({
    id: "supervisor",
    context: {},
    initial: "assessing",
    states: {
      assessing: {
        invoke: {
          src: "assess",
          onDone: {
            target: "deciding",
            actions: assign(({ event }) => ({ state: event.output, reason: decide(event.output) })),
          },
        },
      },
      deciding: {
        always: [
          { guard: ({ context }) => !!context.reason, target: "stopped" },
          { target: "delivering" },
        ],
      },
      delivering: {
        invoke: {
          src: "deliver",
          input: ({ context }) => {
            const last = context.state!.jobs.at(-1);
            return { resume: last?.outcome ? undefined : last?.id };
          },
          onDone: [
            { guard: ({ event }) => !!event.output.job, target: "assessing" },
            // Another process may have cleared the queue between assessment and claim.
            { target: "stopped", actions: assign({ reason: "no_ready_item" }) },
          ],
        },
      },
      stopped: {
        type: "final",
        entry: ({ context }) => {
          if (!context.state!.stop) batch.finish(context.reason!, context.state!.gradient);
        },
      },
    },
    output: ({ context }) => ({ ...context.state!, stop: context.reason! }),
  });
}
