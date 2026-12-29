import { expect, test } from "bun:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { capture, planningUsage } from "./planning-cache.ts";

test("planning replay measures the whole window including cached input", () => {
  const response = fauxAssistantMessage("ok");
  response.usage = { ...response.usage, input: 7, cacheRead: 20, cacheWrite: 0, output: 3, totalTokens: 30 };
  expect(planningUsage(response)).toEqual({
    input: 7, cacheRead: 20, cacheWrite: 0, output: 3, tokens: 30, peakContext: 30,
  });
  response.usage = { ...response.usage, input: 0, cacheRead: 0, output: 0, totalTokens: 0 };
  expect(planningUsage(response).peakContext).toBeNull();
});

test("planning cache arms replay identical conversations and schemas with different session affinity", async () => {
  const plain = await capture("default");
  const keyed = await capture("process");
  expect(keyed.composition).not.toBe(plain.composition);
  const session = keyed.requests[0].options.sessionId;
  expect(session).toMatch(/\S/);
  const model = openaiCodexProvider().getModels().find(m => m.id === "gpt-6.2-sol")!;
  async function prompts({ requests }: typeof plain, sessionId?: string) {
    expect(requests.map(r => r.slot)).toEqual(["interview", "interview", "spec", "slice"]);
    return Promise.all(requests.map(async ({ context, options }, index) => {
      expect(options.reasoning).toBe("medium");
      expect(options.sessionId).toBe(sessionId);
      const messages = context.messages.map(({ timestamp, ...message }) => message);
      expect(messages.filter(m => m.role === "user")).toHaveLength(index + 1);
      const payload = await options.onPayload?.({}, model);
      expect(payload).toMatchObject({ text: { format: { type: "json_schema", strict: true, schema: expect.any(Object) } } });
      return { messages, payload };
    }));
  }
  expect(await prompts(keyed, session)).toEqual(await prompts(plain));
});
