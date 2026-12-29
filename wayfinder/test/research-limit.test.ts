import { expect, test } from "bun:test";
import { contentText, createFauxCore, fauxAssistantMessage as reply, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { createPi } from "../../lib/index.ts";
import { piExecutor } from "../adapters/pi.ts";
import type { Job, Meter } from "../application/ports.ts";
import { project } from "./subscriptions.ts";

const job: Job = {
  slot: "research", destination: "Cancellation", notes: "", prerequisites: [],
  question: { kind: "research", id: "terms", title: "Terms", question: "When do access and billing end?", blockedBy: [] },
};
const handoff = {
  kind: "handoff", text: "Check the remaining billing rules.",
  markdown: "Access ends at expiry. [1]", citations: ["subscription.js"],
};

function fixture(repo: string) {
  const provider = createFauxCore({});
  const requests: { tools: string[]; prompt: string; results: string[] }[] = [];
  const reads: unknown[] = [];
  const usage: { tokens: number; cacheRead: number }[] = [];
  const meter: Meter = {
    promptCacheKey: "research",
    turn(tokens, counts) { usage.push({ tokens, cacheRead: counts!.cacheRead }); },
    model() { return () => {}; },
    tool(_, args) { reads.push(args); return () => {}; },
  };
  const pi = createPi({ ...provider.getModel(), provider: "openai-codex" }, async (model, context, options) => {
    const { messages } = context;
    requests.push({
      tools: getCurrentTools(messages).map(t => t.name),
      prompt: contentText(messages.filter(m => m.role === "user").at(-1)!.content),
      results: messages.flatMap(m => m.role === "toolResult" && !m.isError ? [contentText(m.content)] : []),
    });
    return provider.streamSimple(model, context, options);
  });
  const execute = piExecutor(repo, async () => pi);
  const run = (limits: { toolCalls: number; tokens: number }, citations = handoff.citations) => {
    const read = (path: string) => fauxToolCall("read_source", { path });
    provider.setResponses(Array.from({ length: 40 }, () => () => requests.at(-1)!.tools.length
      ? reply([read("subscription.js"), read("check.js")], { stopReason: "toolUse" })
      : reply(JSON.stringify({ ...handoff, citations }))));
    return execute(job, "Research the terms.", "test", undefined, new AbortController().signal, meter, { limits });
  };
  return { requests, reads, run, usage };
}

test("research withdraws tools before the hard call limit and pins the admitted evidence for handoff", async () => {
  using p = project();
  const { requests, reads, run } = fixture(p.repo);
  expect(await run({ toolCalls: 2, tokens: 600_000 })).toEqual({ ...handoff, citations: ["subscription.js@" + p.base] });
  expect(reads).toEqual([{ path: "subscription.js" }]);
  expect(requests).toHaveLength(2);
  expect(requests[0].tools).toContain("read_source");
  expect(requests[1].tools).toEqual([]);
  expect(requests[1].prompt).toMatch(/handoff/i);
  expect(requests[1].results).toEqual([expect.stringContaining("paidUntil")]);
});

test("research counts cache reads toward handoff even with many tool calls remaining", async () => {
  using p = project();
  const { requests, reads, run, usage } = fixture(p.repo);
  expect(await run({ toolCalls: 80, tokens: 30_000 })).toMatchObject({ kind: "handoff" });
  expect(reads.length).toBeLessThan(72);
  expect(requests.at(-1)!.tools).toEqual([]);
  const spent = (turns: typeof usage) => turns.reduce((sum, turn) => sum + turn.tokens, 0);
  expect(spent(usage.slice(0, -2))).toBeLessThan(21_000);
  expect(spent(usage.slice(0, -1))).toBeGreaterThanOrEqual(21_000);
  expect(usage.reduce((sum, turn) => sum + turn.tokens - turn.cacheRead, 0)).toBeLessThan(21_000);
  expect(spent(usage)).toBeLessThanOrEqual(30_000);
});

test("a handoff cannot cite the rest of a batch stopped before dispatch", async () => {
  using p = project();
  const { reads, run } = fixture(p.repo);
  await expect(run({ toolCalls: 2, tokens: 600_000 }, ["check.js"])).rejects.toThrow("source read");
  expect(reads).toEqual([{ path: "subscription.js" }]);
});
