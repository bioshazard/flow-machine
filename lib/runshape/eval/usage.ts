import type { TokenBreakdown } from "../sdk/index.ts";

export type Usage = TokenBreakdown & { tokens: number; peakContext?: number | null };
type Sample = Usage & { calls?: number };
export const counters = ["input", "cacheRead", "cacheWrite", "output", "tokens"] as const;

export function emptyUsage(): Usage {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, tokens: 0 };
}

export function isUsage(value: unknown): value is Usage {
  if (!value || typeof value !== "object") return false;
  const row = value as Usage;
  return counters.every(k => Number.isSafeInteger(row[k]) && row[k] >= 0) &&
    (row.peakContext == null || (Number.isSafeInteger(row.peakContext) && row.peakContext >= 0)) &&
    row.tokens === row.input + row.cacheRead + row.cacheWrite + row.output;
}

export function addUsage(total: Usage, usage: Sample) {
  if (!Number.isSafeInteger(total.tokens + usage.tokens)) throw new Error("Token total exceeds safe integer range.");
  for (const k of counters) total[k] += usage[k];
  // A job that never called a model has no window to measure. Once a
  // call lacks a reading, a later sample cannot establish the full peak.
  if (!usage.tokens && usage.calls === 0) return;
  total.peakContext = total.peakContext === null || usage.peakContext == null
    ? null : Math.max(total.peakContext ?? 0, usage.peakContext);
}

export function measured<T extends Usage>(total: T) {
  return { ...total, peakContext: total.peakContext ?? null };
}

export function sumUsage(rows: Iterable<Sample>) {
  const total = emptyUsage();
  for (const row of rows) {
    if (!isUsage(row)) throw new Error("Invalid usage.");
    addUsage(total, row);
  }
  return measured(total);
}
