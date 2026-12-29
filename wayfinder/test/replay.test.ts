import { expect, test } from "bun:test";
import { createFauxCore, fauxAssistantMessage as reply, fauxToolCall as tool } from "@earendil-works/pi-ai";
import { createPi, workflowProfile } from "../../lib/index.ts";
import { replay } from "./replay.ts";

test("a replay checks the candidate independently and preserves the same first request on failure", async () => {
  const provider = createFauxCore({ models: [{ id: "worker", reasoning: true }] });
  const calls: string[] = [];
  const connect = async (id: string) => createPi(provider.getModel(), (model, context, options) => {
    calls.push(id + " " + options?.reasoning);
    return provider.streamSimple(model, context, options);
  });
  const edit = (path: string, before: string, addition: string) => reply(tool("edit", {
    path, before, after: before + "\n" + addition,
  }), { stopReason: "toolUse" });
  const check = () => reply(tool("check", {}), { stopReason: "toolUse" });
  const candidate = reply(JSON.stringify({ kind: "candidate", text: "Implemented" }));
  const change = edit("subscription.js", "export const active = (s, now) => now < s.paidUntil;",
    "export const cancel = s => ({ ...s, renew: false });");
  const models = workflowProfile();
  provider.setResponses([
    edit("check.js", "import { active } from \"./subscription.js\";",
      'import { cancel } from "./subscription.js";\nassert.equal(cancel({renew:true}).renew, false);'),
    check(), change, check(), candidate,
  ]);
  const first = await replay("A", models.large, connect);
  expect(first).toMatchObject({ verified: true, redGreen: true, calls: 5 });
  expect(first.peakContext).toBeGreaterThan(0);
  expect(first.peakContext).toBeLessThan(first.tokens);
  expect(calls).toEqual(Array(5).fill("gpt-6.2-sol medium"));

  // The original checks pass. The independent gate rejects a change with no new tests.
  provider.setResponses([change, check(), candidate]);
  const next = await replay("A", { ...models.small, reasoning: "high" }, connect);
  expect(next).toMatchObject({ verified: false, failure: "verification", redGreen: false,
    request: first.request, parent: first.parent, harness: first.harness, composition: first.composition });
  expect(calls.at(-1)).toBe("gpt-6-luna high");
});
