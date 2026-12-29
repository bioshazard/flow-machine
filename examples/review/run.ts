import { resolve } from "node:path";
import { createActor, toPromise } from "xstate";
import type { Pi } from "../../lib/index.ts";
import { digest, harnessId, memoryRegistry, type Composition, type Registry } from "../../lib/runshape/core/index.ts";
import { bindGraph, type Trace } from "../../lib/runshape/sdk/index.ts";
import { inspectSession } from "../../lib/runshape/xstate/index.ts";
import type { ReviewInput } from "../reviewer/contract.ts";
import { assertReviewer, reviewer, reviewerHarness, ReviewFailure, reviewSlot } from "../reviewer/index.ts";
import { executable } from "../shared/source.ts";
import { reviewMachine } from "./machine.ts";

const graph = {
  ...executable(import.meta.path, [resolve(import.meta.dir, "../reviewer/prompt.ts")]),
  entrypoint: "patch", slots: { review: reviewSlot },
};
const segmentation = "one-patch/v1";

export function reviewDefinition(model?: string): Composition {
  return {
    graph: structuredClone(graph), segmentation, limits: { wallMs: 120_000, transitions: 4, artifacts: 0 },
    bindings: { review: reviewerHarness(model) },
  };
}

export async function runReview(input: ReviewInput, options: {
  composition?: Composition;
  connect?: (model?: string) => Promise<Pi>;
  registry?: Registry;
  emit?(event: Trace): void;
} = {}) {
  const registry = options.registry ?? memoryRegistry();
  const id = registry.publish(options.composition === undefined ? reviewDefinition() : options.composition, "patch review");
  const composition = registry.load(id);
  if (digest(composition.graph) !== digest(graph) || composition.segmentation !== segmentation) {
    throw new Error("Pinned graph or dependencies differ. Use the original review checkout and Bun version.");
  }
  if (composition.limits.transitions < 2) throw new Error("Patch review requires two transitions.");
  assertReviewer(composition.bindings.review);
  const { binding, reviewPatch } = reviewer(options.connect);
  const openSession = bindGraph({ graph, segmentation }, [binding]);
  const pin = registry.start(crypto.randomUUID(), { composition: id });
  const session = openSession({
    pin, composition, input, emit: options.emit ?? (() => {}),
    environment: { bun: Bun.version }, state: { history: "fresh" },
  });
  const machine = reviewMachine((request, signal) => reviewPatch(session, request, signal));
  const actor = createActor(machine, { input, inspect: inspectSession(session) });
  const done = toPromise(actor);
  try {
    actor.start();
    const verdict = await done;
    session.close("completed", digest(verdict));
    return {
      run: session.run, process: pin.process, snapshot: pin.snapshot, composition: id,
      harness: harnessId(composition.bindings.review), verdict,
    };
  } catch (error) {
    session.close(error instanceof ReviewFailure ? error.status : "failed");
    throw error;
  }
}
