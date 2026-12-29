// Freeze the machine's provider requests offline. Live replies are metered
// in isolation, never sent back into Pi's tool loop or the next prompt.
import assert from "node:assert/strict";
import {
  contentText, createFauxCore, createModels, fauxAssistantMessage,
  type AssistantMessage, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  closeOpenAICodexWebSocketSessions, getOpenAICodexWebSocketDebugStats,
} from "@earendil-works/pi-ai/api/openai-codex-responses";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { codexCredentials } from "../../lib/auth.ts";
import { createPi } from "../../lib/index.ts";
import { digest } from "../../lib/runshape/core/index.ts";
import { sumUsage } from "../../lib/runshape/eval/index.ts";
import { piExecutor } from "../adapters/pi.ts";
import { open } from "../compose.ts";
import { project, spec, tickets } from "./subscriptions.ts";

const id = "gpt-6.2-sol";
const model = openaiCodexProvider().getModels().find(m => m.id === id)!;
type Request = { slot: string; context: TranscriptContext; options: SimpleStreamOptions };

export async function capture(planningCache: "process" | "default") {
  using p = project();
  const requests: Request[] = [];
  const script = createFauxCore({ provider: model.provider, api: model.api });
  script.setResponses([
    { kind: "question", text: "Should access end immediately?", notes: [], testing: [] },
    { kind: "spec", text: "Keep paid access and allow undo before expiry.", notes: [], testing: [] },
    spec, { tickets },
  ].map(reply => fauxAssistantMessage(JSON.stringify(reply))));
  const executor = piExecutor(p.repo, async requested => createPi(model, (m, context, options) => {
    assert.equal(requested, id);
    assert.equal(options?.reasoning, "medium");
    const last = context.messages.at(-1);
    assert.ok(last?.role === "user");
    requests.push({ slot: JSON.parse(contentText(last.content)).slot, context, options });
    return script.streamSimple(m, context, { reasoning: options.reasoning });
  }));
  const effort = open({
    repo: p.repo, dir: p.dir, id: "cache", model: id, executor, check: ["true"],
    tuning: { planningCache, reasoning: { interview: "medium", spec: "medium", slice: "medium" } },
  });
  try {
    await effort.turn({ type: "say", text: "Plan self-service cancellation and undo. Break it into tickets." });
    const draft = await effort.turn({ type: "say", text: "Keep paid access. Allow undo only before expiry." });
    const plan = await effort.turn({ type: "confirmTesting", id: draft.testingId! });
    assert.equal(plan.phase, "approval");
    assert.deepEqual(requests.map(r => r.slot), ["interview", "interview", "spec", "slice"]);
    return { composition: effort.composition, requests };
  } finally { effort.close(); executor.close(); }
}

export function planningUsage(response: AssistantMessage) {
  const { input, cacheRead, cacheWrite, output, totalTokens } = response.usage;
  const used = calculateContextTokens(response.usage);
  return { input, cacheRead, cacheWrite, output, tokens: totalTokens,
    peakContext: Number.isSafeInteger(used) && used > 0 && used <= model.contextWindow ? used : null };
}

async function compare(reverse: boolean) {
  const models = createModels({ credentials: codexCredentials() });
  models.setProvider(openaiCodexProvider());
  const expected: string[] = [];
  const arms = ["default", "reconnect", "reuse"] as const;
  for (const arm of reverse ? arms.toReversed() : arms) {
    const { composition, requests } = await capture(arm === "default" ? "default" : "process");
    const key = requests[0].options.sessionId;
    assert.equal(!!key, arm !== "default");
    const turns = [];
    try {
      for (const [i, { slot, context, options }] of requests.entries()) {
        assert.equal(options.sessionId, key);
        if (key && arm === "reconnect") closeOpenAICodexWebSocketSessions(key);
        const response = await models.streamSimple(model, context, {
          reasoning: options.reasoning, sessionId: key, transport: "websocket",
          signal: AbortSignal.timeout(120_000),
          async onPayload(payload, m) {
            const body = await options.onPayload!(payload, m) as Record<string, unknown>;
            const { prompt_cache_key, ...rest } = body;
            assert.equal(prompt_cache_key, key);
            assert.ok(!rest.previous_response_id);
            const request = digest(JSON.stringify(rest));
            expected[i] ??= request;
            assert.equal(request, expected[i], "Changed provider request at " + slot);
            return body;
          },
        }).result();
        if (response.stopReason !== "stop" && response.stopReason !== "toolUse") {
          throw new Error(arm + " " + slot + ": " + response.errorMessage);
        }
        turns.push({ slot, request: expected[i], ...planningUsage(response), stop: response.stopReason });
      }
      const stats = key && getOpenAICodexWebSocketDebugStats(key);
      if (key) assert.ok(stats && stats.fullContextRequests === turns.length && !stats.deltaRequests &&
        !stats.sseFallbacks && !stats.websocketFailures && stats.connectionsReused === (arm === "reuse" ? turns.length - 1 : 0));
      console.log(JSON.stringify({ arm, reverse, model: id, reasoning: "medium", composition, turns, totals: sumUsage(turns),
        ...(stats && { created: stats.connectionsCreated, reused: stats.connectionsReused }) }));
    } finally { if (key) closeOpenAICodexWebSocketSessions(key); }
  }
}

if (import.meta.main) {
  const [flag, order, ...extra] = process.argv.slice(2);
  assert.ok(flag === "--live" && (!order || order === "--reverse") && !extra.length,
    "Run with --live [--reverse] to spend model tokens on a planning replay.");
  await compare(order === "--reverse");
}
