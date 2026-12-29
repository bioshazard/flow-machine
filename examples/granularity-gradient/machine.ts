import { readFileSync } from "node:fs";
import { obj, oneOf, str } from "@earendil-works/pi-schema";
import { assign, fromPromise, setup } from "xstate";
import { createCodex, type Pi } from "../../lib/index.ts";
import type { Snapshot, Store } from "./database.ts";
import { active, inspect, validate, type Backlog } from "./gradient.ts";
import { stagingArea } from "./tools.ts";

const skill = readFileSync(new URL("./SKILL.md", import.meta.url), "utf8");
const decision = obj({ action: oneOf(["apply", "hold"]), summary: str() });

type Input = { instruction: string; dryRun: boolean };
type Output = Snapshot & { summary: string; gradient: ReturnType<typeof inspect> };
type Context = Input & Snapshot & { summary: string; changed: boolean };
type Proposal = { items: Backlog; summary: string; changed: boolean };

export function maintenance(store: Store, connect: () => Promise<Pi> = createCodex) {
  return setup({
    types: { input: {} as Input, context: {} as Context, output: {} as Output },
    actors: {
      plan: fromPromise<Proposal, Context>(async ({ input, signal }) => {
        const pi = await connect();
        const stage = stagingArea(input.items);
        const result = await pi.structured({
          schema: decision,
          systemPrompt: skill,
          input: input.instruction || "Maintain the current gradient using only the existing backlog.",
          tools: [stage.tool],
          signal,
        });
        const items = result.action === "apply" ? stage.proposal() : input.items;
        validate(items);
        return { items, summary: result.summary, changed: JSON.stringify(items) !== JSON.stringify(input.items) };
      }),
      save: fromPromise<number, Snapshot>(({ input }) => Promise.resolve(store.commit(input))),
    },
  }).createMachine({
    context: ({ input }) => ({ ...input, ...store.read(), summary: "", changed: false }),
    initial: "inspecting",
    states: {
      inspecting: {
        always: [
          {
            guard: ({ context }) => !context.instruction && !active(context.items).length,
            target: "unchanged",
            actions: assign({ summary: "No active items." }),
          },
          { target: "planning" },
        ],
      },
      planning: {
        invoke: {
          src: "plan",
          input: ({ context }) => context,
          onDone: {
            target: "deciding",
            actions: assign(({ event }) => event.output),
          },
        },
      },
      deciding: {
        always: [
          { guard: ({ context }) => !context.changed, target: "unchanged" },
          { guard: ({ context }) => context.dryRun, target: "preview" },
          { target: "committing" },
        ],
      },
      committing: {
        invoke: {
          src: "save",
          input: ({ context }) => context,
          onDone: { target: "saved", actions: assign({ revision: ({ event }) => event.output }) },
        },
      },
      saved: { type: "final" },
      preview: { type: "final" },
      unchanged: { type: "final" },
    },
    output: ({ context }) => ({
      revision: context.revision,
      summary: context.summary,
      gradient: inspect(context.items),
      items: active(context.items),
    }),
  });
}
