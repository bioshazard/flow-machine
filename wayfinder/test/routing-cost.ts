// Offline: bun wayfinder/test/routing-cost.ts [routing.jsonl ...]  (or stdin)
import { isAttempt, isUsage, summarizeAttempts, sumUsage, type Attempt } from "../../lib/runshape/eval/index.ts";
import { jobCosts, type PricedJob } from "./codex-cost.ts";

type Job = PricedJob & { slot: string; reasoning: string; wallMs: number; status: string };
type Row = Attempt & {
  context: string; routing: string; seconds: number; calls: number; redGreen: boolean;
  resolved: Record<string, string>; runs: Job[];
};

function validate(row: Row) {
  if (!isAttempt(row) || !row.verifier || typeof row.context !== "string" || !row.context.trim() ||
    typeof row.routing !== "string" || !row.routing.trim() || typeof row.redGreen !== "boolean" ||
    !Number.isFinite(row.seconds) || row.seconds < 0 || !Array.isArray(row.runs) || !row.runs.length) {
    throw new Error("Expected a compare.ts --routing measurement.");
  }
  for (const job of row.runs) {
    if (!isUsage(job) || !job.slot || !job.model || !job.reasoning || row.resolved?.[job.slot] !== job.model ||
      !Number.isSafeInteger(job.calls) || job.calls < (job.tokens ? 1 : 0) ||
      !Number.isFinite(job.wallMs) || job.wallMs < 0 || !job.status) throw new Error("Invalid routing job.");
  }
  const measured = sumUsage(row.runs);
  for (const k of ["input", "output", "cacheRead", "cacheWrite", "peakContext"] as const) {
    if (measured[k] !== (row[k] ?? null)) throw new Error(`Inconsistent ${k} total.`);
  }
  if (row.runs.reduce((sum, job) => sum + job.calls, 0) !== row.calls) throw new Error("Inconsistent calls total.");
}

export function summarize(jsonl: string) {
  const rows: Row[] = jsonl.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
  if (!rows.length) throw new Error("No routing measurements.");
  const arms = new Map<string, Row[]>();
  for (const row of rows) {
    validate(row);
    for (const key of ["context", "graph", "verifier", "workload"] as const) {
      if (row[key] !== rows[0][key]) throw new Error(`Cannot compare different ${key} values.`);
    }
    if (!arms.has(row.routing)) arms.set(row.routing, []);
    arms.get(row.routing)!.push(row);
  }
  return Array.from(arms, ([routing, arm]) => {
    const groups = summarizeAttempts(arm);
    if (groups.length !== 1) throw new Error(`Model or composition changed within ${routing}.`);
    const { attempts, verified, totals, composition } = groups[0];
    const deliveries = arm.filter(row => row.verified);
    const jobs = arm.flatMap(row => row.runs);
    const efforts = new Map<string, string>();
    for (const job of jobs) {
      if (efforts.has(job.slot) && efforts.get(job.slot) !== job.reasoning) {
        throw new Error(`Reasoning changed within ${routing} for ${job.slot}.`);
      }
      efforts.set(job.slot, job.reasoning);
    }
    const workers = jobs.filter(job => job.slot === "implement");
    const costs = jobCosts(jobs, verified);
    return {
      routing, context: arm[0].context, composition, attempts, verified, totals,
      redGreen: arm.filter(row => row.redGreen).length,
      meanSeconds: arm.reduce((sum, row) => sum + row.seconds, 0) / attempts,
      meanVerifiedSeconds: verified ? deliveries.reduce((sum, row) => sum + row.seconds, 0) / verified : null,
      revised: deliveries.filter(row => row.runs.filter(job => job.slot === "implement").length > 2).length,
      workers: workers.length, workerSeconds: workers.reduce((sum, job) => sum + job.wallMs, 0) / 1000,
      failedJobs: jobs.filter(job => job.status !== "completed").length, ...costs,
      usdPerAttempt: costs.unmeteredJobs ? null : costs.meteredUsd / attempts,
    };
  });
}

if (import.meta.main) {
  const paths = Bun.argv.slice(2);
  const jsonl = paths.length ? (await Promise.all(paths.map(p => Bun.file(p).text()))).join("\n") : await Bun.stdin.text();
  for (const result of summarize(jsonl)) console.log(JSON.stringify(result));
}
