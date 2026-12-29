import { calculateCost } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { Usage } from "../../lib/runshape/eval/index.ts";

export type PricedJob = Usage & { model: string; calls: number };
const catalog = new Map(openaiCodexProvider().getModels().map(m => [m.id, m]));

// Catalog estimate for recorded usage. A job can span multiple calls, but
// pricing tiers apply to each call separately. Don't guess across a threshold.
function price(job: PricedJob) {
  const model = catalog.get(job.model);
  if (!model) throw new Error(`Unknown Codex model ${job.model}`);
  if (!job.tokens) return null;
  if (job.calls > 1 && model.cost.tiers?.some(t => job.tokens - job.output > t.inputTokensAbove)) {
    throw new Error("Need per-call usage for tiered pricing.");
  }
  const { input, output, cacheRead, cacheWrite, tokens } = job;
  return calculateCost(model, { input, output, cacheRead, cacheWrite, totalTokens: tokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }).total;
}

export function jobCosts(jobs: readonly PricedJob[], verified: number) {
  const prices = jobs.map(price);
  const unmeteredJobs = prices.filter(usd => usd === null).length;
  const meteredUsd = prices.reduce<number>((sum, usd) => sum + (usd ?? 0), 0);
  return { unmeteredJobs, meteredUsd, usdPerVerified: unmeteredJobs || !verified ? null : meteredUsd / verified };
}
