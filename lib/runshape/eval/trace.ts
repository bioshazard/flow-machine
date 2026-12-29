import type { Trace } from "../sdk/index.ts";
import { addUsage, emptyUsage, isUsage, measured, type Usage } from "./usage.ts";

type ToolCall = { name?: string; status?: string };
type Job = Usage & { slot: string; calls: number; initialCacheRead?: number; tools: ToolCall[] };

function windowUsage({ contextUsed: used, contextSize: size }: Trace) {
  return typeof used === "number" && Number.isSafeInteger(used) && used >= 0 &&
    typeof size === "number" && Number.isSafeInteger(size) && size > 0 && used <= size ? used : null;
}

// A trial can span several commands. Count turns once, even when jobs overlap.
// Root totals are cross-checks. A lost turn cannot be priced as zero.
export function measureTrace(events: Iterable<Trace>) {
  const jobs = new Map<string, Job>();
  const tools = new Map<string, ToolCall>();
  const total = { ...emptyUsage(), calls: 0 };
  let process: string | undefined;
  let run: string | undefined;
  let before = 0;
  let completed = false;
  for (const e of events) {
    if (e.type === "run.start") {
      if (run || typeof e.process !== "string" || (process && process !== e.process)) {
        throw new Error("Expected one process with complete trace segments");
      }
      process = e.process;
      run = e.run;
      before = total.tokens;
      continue;
    }
    if (e.run !== run) throw new Error("Unexpected trace segment");
    if (e.type === "run.end") {
      if (e.partial || tools.size || e.tokens !== total.tokens - before) throw new Error("Incomplete trace usage");
      run = undefined;
      completed = true;
      continue;
    }
    if (e.type === "harness.start") {
      if (typeof e.slot !== "string" || typeof e.invocation !== "string" || jobs.has(e.invocation)) {
        throw new Error("Invalid trace invocation");
      }
      jobs.set(e.invocation, { ...emptyUsage(), slot: e.slot, calls: 0, tools: [] });
    } else if (e.type === "turn") {
      const job = jobs.get(String(e.invocation));
      const usage = { ...e.breakdown as object, tokens: e.tokens, peakContext: windowUsage(e) };
      if (!job || !isUsage(usage)) throw new Error("Missing or inconsistent turn usage");
      job.initialCacheRead ??= usage.cacheRead;
      job.calls++;
      total.calls++;
      addUsage(job, usage);
      addUsage(total, usage);
    } else if (e.type === "call.start" && e.kind === "tool") {
      const job = jobs.get(String(e.invocation));
      if (!job || typeof e.call !== "string") throw new Error("Unattributed tool call");
      const tool = { name: typeof e.name === "string" ? e.name : undefined };
      job.tools.push(tool);
      tools.set(e.call, tool);
    } else if (e.type === "call.end" && e.kind === "tool") {
      const tool = tools.get(String(e.call));
      if (!tool || typeof e.status !== "string") throw new Error("Unattributed tool result");
      tool.status = e.status;
      tools.delete(String(e.call));
    }
  }
  if (!completed || run) throw new Error("Incomplete trace");
  return { ...measured(total), jobs: [...jobs.values()].map(measured) };
}
