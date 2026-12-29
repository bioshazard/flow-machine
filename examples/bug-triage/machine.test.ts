import { expect, test } from "bun:test";
import { createFauxCore, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { createActor, toPromise } from "xstate";
import { createPi } from "../../lib/index.ts";
import { triage } from "./machine.ts";

const complete = { hasSteps: true, hasExpected: true, hasActual: true };

// Hold the report and review constant. Only the structured response changes.
function run(facts: unknown) {
  const provider = createFauxCore({});
  provider.setResponses([
    reply("The reviewer considered steps, expected behavior and actual behavior."),
    reply(JSON.stringify(facts)),
    reply("Draft issue"),
  ]);
  const machine = triage(createPi(provider.getModel(), provider.streamSimple));
  const actor = createActor(machine, { input: "Export failed." });
  return { actor, result: toPromise(actor.start()), state: provider.state };
}

test("complete evidence invokes Pi again to draft an issue", async () => {
  const { actor, result, state } = run(complete);
  expect(await result).toEqual({ facts: complete, draft: "Draft issue" });
  expect(actor.getSnapshot().value).toBe("drafted");
  expect(state.callCount).toBe(3);
});

for (const [field, question] of Object.entries({
  hasSteps: "What steps reproduce the problem?",
  hasExpected: "What did you expect to happen?",
  hasActual: "What happened instead?",
})) {
  test(`missing ${field} asks one question and skips drafting`, async () => {
    const facts = { ...complete, [field]: false };
    const { actor, result, state } = run(facts);
    expect(await result).toEqual({ facts, questions: [question] });
    expect(actor.getSnapshot().value).toBe("needsDetails");
    expect(state.callCount).toBe(2);
  });
}

test("a truthy string fails validation before the guard can run", async () => {
  const { result, state } = run({ ...complete, hasSteps: "false" });
  await expect(result).rejects.toThrow("schema");
  expect(state.callCount).toBe(2);
});
