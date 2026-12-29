import { assign, setup } from "xstate";
import { subagentActor } from "../../lib/subagents/adapters/xstate.ts";
import type { Dispatcher, Result } from "../../lib/subagents/index.ts";

// Both children receive the same question and report only to the parent.
export function audit<H, O, A>(runtime: Pick<Dispatcher<H, O, A>, "spawn">) {
  type Reports = Partial<Record<"scout" | "reviewer", Result<O, A>>>;
  return setup({
    types: {
      input: {} as string,
      context: {} as { task: string; reports: Reports },
      output: {} as Reports,
    },
    actors: { child: subagentActor(runtime) },
  }).createMachine({
    context: ({ input }) => ({ task: input, reports: {} }),
    initial: "investigating",
    states: {
      investigating: {
        type: "parallel",
        states: {
          mapping: {
            initial: "running",
            states: {
              running: {
                invoke: {
                  src: "child",
                  input: ({ context }) => ({ task: { agent: "scout", task: context.task } }),
                  onDone: {
                    target: "done",
                    actions: assign({ reports: ({ context, event }) => ({ ...context.reports, scout: event.output }) }),
                  },
                },
              },
              done: { type: "final" },
            },
          },
          reviewing: {
            initial: "running",
            states: {
              running: {
                invoke: {
                  src: "child",
                  input: ({ context }) => ({ task: { agent: "reviewer", task: context.task } }),
                  onDone: {
                    target: "done",
                    actions: assign({ reports: ({ context, event }) => ({ ...context.reports, reviewer: event.output }) }),
                  },
                },
              },
              done: { type: "final" },
            },
          },
        },
        onDone: "finished",
      },
      finished: { type: "final" },
    },
    output: ({ context }) => context.reports,
  });
}
