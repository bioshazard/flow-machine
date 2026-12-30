import { setupAgent } from "@statelyai/agent";
import { z } from "zod";

const revision = z.string().min(1);
const head = z.string().min(1);
const approval = z.object({ revision, build: z.boolean() });

// This machine consumes facts. It cannot authorize a real build or run a tool.
export const wayfinder = setupAgent({
  input: z.object({ revision }),
  output: z.object({ outcome: z.enum(["delivered", "blocked", "rejected"]), head: head.optional() }),
  context: z.object({
    revision, request: approval.nullable(), repair: z.boolean(),
    head: head.nullable(), checked: head.nullable(),
    spec: head.nullable(), standards: head.nullable(),
  }),
  events: {
    approval, planned: {}, implement: z.object({ revision }), land: z.object({ head }),
    check: z.object({ head, passed: z.boolean() }),
    review: z.object({ head, axis: z.enum(["spec", "standards"]) }),
  },
  guards: {
    authorized: ({ context }) => context.request?.build === true && context.request.revision === context.revision,
  },
}).createMachine({
  id: "stately-wayfinder",
  initial: "awaitingApproval",
  context: ({ input }) => ({
    revision: input.revision, request: null, repair: false,
    head: null, checked: null, spec: null, standards: null,
  }),
  states: {
    awaitingApproval: {
      on: {
        approval: ({ event }) => ({
          target: "authorize", context: { request: { revision: event.revision, build: event.build } },
        }),
      },
    },
    authorize: {
      type: "choice",
      choice: ({ context, event, guards }) => {
        if (guards.authorized({ context, event })) return { target: "implementing" };
        if (context.request?.revision !== context.revision) return { target: "rejected" };
        return { target: "saving" };
      },
    },
    saving: { on: { planned: { target: "awaitingApproval", context: { request: null } } } },
    implementing: {
      on: { implement: ({ context, event }) =>
        event.revision === context.revision ? { target: "landing" } : undefined },
    },
    landing: {
      on: { land: ({ event }) => ({ target: "checking", context: { head: event.head } }) },
    },
    checking: {
      on: {
        check: ({ context, event }) => {
          if (event.head !== context.head) return;
          if (event.passed) return { target: "reviewing", context: { checked: event.head } };
          return context.repair ? { target: "blocked" } : { target: "implementing", context: { repair: true } };
        },
      },
    },
    reviewing: {
      on: {
        review: ({ context, event }) => {
          if (event.head !== context.checked || context[event.axis]) return;
          const other = event.axis === "spec" ? context.standards : context.spec;
          return { target: other ? "delivered" : "reviewing", context: { [event.axis]: event.head } };
        },
      },
    },
    delivered: { type: "final", output: ({ context }) => ({ outcome: "delivered", head: context.head! }) },
    blocked: { type: "final", output: ({ context }) => ({ outcome: "blocked", head: context.head! }) },
    rejected: { type: "final", output: () => ({ outcome: "rejected" }) },
  },
});
