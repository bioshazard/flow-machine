import { expect, test } from "bun:test";
import { createFauxCore, fauxAssistantMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import { assertCompatible, factoryDefinition } from "../examples/orchestrator/definition.ts";
import { reviewDefinition, runReview } from "../examples/review/run.ts";
import { createPi } from "../lib/index.ts";
import { memoryRegistry, systemPrompt, type Composition } from "../lib/runshape/core/index.ts";
import { capturePrompt, componentId, promptId, resolvePrompt, type Component, type PromptRecipe } from "../lib/runshape/prompts/index.ts";

test("delivery and standalone review adopt a shared project rule independently", async () => {
  const delivery = factoryDefinition(), standalone = reviewDefinition();
  const components = new Map<string, Component>();
  const releases = memoryRegistry();
  const first = "Preserve ticket numbers.", second = "Preserve leading zeroes in ticket numbers.";
  function capture(base: Composition, slot: string) {
    return capturePrompt({ ...base.bindings[slot], agents: [first] }, (id, text) => components.set(id, text));
  }
  function publish(base: Composition, slot: string, recipe: PromptRecipe) {
    const h = resolvePrompt(base.bindings[slot], recipe, id => components.get(id)!);
    return releases.publish({ ...base, bindings: { ...base.bindings, [slot]: h } }, promptId(recipe));
  }

  const reviewer = capture(delivery, "review"), worker = capture(delivery, "implement");
  expect(worker.agents).toEqual(reviewer.agents);
  expect(promptId(worker)).not.toBe(promptId(reviewer));
  const original = publish(delivery, "review", reviewer);
  const implementation = publish(delivery, "implement", worker);

  components.set(componentId(second), second);
  const updated = { ...reviewer, agents: [componentId(second)] };
  expect(promptId(updated)).not.toBe(promptId(reviewer));
  const review = publish(standalone, "review", updated);
  expect(publish(delivery, "review", reviewer)).toBe(original);
  const adopted = publish(delivery, "review", updated);
  const updatedImplementation = publish(delivery, "implement", { ...worker, agents: updated.agents });
  components.clear();

  const next = releases.load(adopted);
  assertCompatible(next);
  expect(next.graph).toEqual(delivery.graph);
  expect(next.bindings.implement).toEqual(delivery.bindings.implement);
  expect(next.bindings.review).toEqual(releases.load(review).bindings.review);
  expect(releases.load(original).bindings.review.agents).toEqual([first]);
  for (const [id, rule] of [[implementation, first], [updatedImplementation, second]]) {
    const pinned = releases.load(id);
    expect(pinned.graph).toEqual(delivery.graph);
    expect(pinned.bindings.review).toEqual(delivery.bindings.review);
    expect(pinned.bindings.implement).toEqual({ ...delivery.bindings.implement, agents: [rule] });
  }

  const provider = createFauxCore({});
  provider.setResponses([({ messages }) => {
    const system = messages[0];
    if (system.role !== "system") throw new Error("Missing reviewer prompt.");
    expect(getSystemMessageText(system)).toBe(second + "\n\n" + systemPrompt(standalone.bindings.review));
    return fauxAssistantMessage(JSON.stringify({ decision: "changes_requested", summary: "Lost zeroes", checks: [] }));
  }]);
  await runReview({ item: { id: 1, title: "Ticket", criteria: ["Keep 007"] }, diff: "-007\n+7" }, {
    composition: releases.load(review), connect: async () => createPi(provider.getModel(), provider.streamSimple),
  });
});
