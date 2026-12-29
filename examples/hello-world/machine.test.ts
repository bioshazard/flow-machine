import { expect, test } from "bun:test";
import {
  contentText,
  createFauxCore,
  fauxAssistantMessage as reply,
  fauxText,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import { createActor, toPromise } from "xstate";
import { helloWorld } from "./machine.ts";
import { createPi } from "../../lib/index.ts";

function run(responses: FauxResponseStep[], json = true) {
  const provider = createFauxCore({});
  provider.setResponses(responses);
  const pi = createPi(provider.getModel(), provider.streamSimple);
  const machine = helloWorld(pi);
  const actor = createActor(machine, { input: { prompt: "Say hello", json } });
  return { result: toPromise(actor.start()), state: provider.state };
}

test("plain mode returns Pi's answer in one request", async () => {
  const { result, state } = run([reply("hi")], false);
  expect(await result).toBe("hi");
  expect(state.callCount).toBe(1);
});

test("the final user message preserves quotes and line breaks", async () => {
  const answer = 'one\n"two"';
  let received: string | undefined;
  const { result, state } = run([
    reply([fauxText("one"), fauxText('"two"')]),
    context => {
      const last = context.messages.at(-1);
      if (last?.role === "user") received = contentText(last.content);
      return reply(JSON.stringify({ text: answer }));
    },
  ]);
  expect(await result).toEqual({ text: answer });
  expect(received).toBe(answer);
  expect(state.callCount).toBe(2);
});

test("a truncated answer never reaches the formatter", async () => {
  const { result, state } = run([reply("hel", { stopReason: "length" })]);
  await expect(result).rejects.toThrow("did not finish");
  expect(state.callCount).toBe(1);
});

for (const [name, response, error] of [
  ["plain text", reply("hello"), "invalid JSON"],
  ["missing text", reply("{}"), "schema"],
  ["wrong type", reply('{"text":42}'), "schema"],
  ["extra fields", reply('{"text":"hello","other":1}'), "schema"],
  ["changed answer", reply('{"text":"Hello!"}'), "changed"],
  ["truncated JSON response", reply('{"text":"hello"}', { stopReason: "length" }), "did not finish"],
] as const) {
  test(`rejects ${name} without a third model request`, async () => {
    const { result, state } = run([reply("hello"), response]);
    await expect(result).rejects.toThrow(error);
    expect(state.callCount).toBe(2);
  });
}
