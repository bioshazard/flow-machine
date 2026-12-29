import { assign, fromPromise, setup } from "xstate";
import type { Review, ReviewInput } from "../reviewer/contract.ts";

export function reviewMachine(review: (input: ReviewInput, signal: AbortSignal) => Promise<Review>) {
  return setup({
    types: {
      input: {} as ReviewInput,
      context: {} as { input: ReviewInput; verdict?: Review },
      output: {} as Review,
    },
    actors: { review: fromPromise<Review, ReviewInput>(({ input, signal }) => review(input, signal)) },
  }).createMachine({
    id: "patch",
    context: ({ input }) => ({ input }),
    initial: "reviewing",
    states: {
      reviewing: {
        invoke: {
          src: "review", input: ({ context }) => context.input,
          onDone: { target: "deciding", actions: assign({ verdict: ({ event }) => event.output }) },
        },
      },
      deciding: {
        always: [
          { guard: ({ context }) => context.verdict!.decision === "approve", target: "approved" },
          { target: "changes_requested" },
        ],
      },
      approved: { type: "final" },
      changes_requested: { type: "final" },
    },
    output: ({ context }) => context.verdict!,
  });
}
