export type Trace = { run: string; at: number; type: string; [field: string]: unknown };

// Only the last root can be open. A crash can lose usage and results, so
// report the durable observations without manufacturing terminal spans.
export function recoverInterrupted(history: readonly Trace[], at: number): Trace | undefined {
  const last = history.at(-1);
  if (!last || last.type === "run.end") return;
  const start = history.findLastIndex(event => event.type === "run.start" && event.run === last.run);
  if (start < 0) return;

  const invocations = new Set<string>();
  const calls = new Map<string, { invocation: string; call: string }>();
  const used = { transitions: 0, artifacts: 0, tokens: 0, toolCalls: 0 };
  for (const { run, type, invocation, call, tokens } of history.slice(start)) {
    if (run !== last.run) continue;
    switch (type) {
      case "run.end": return;
      case "transition": used.transitions++; break;
      case "artifact": used.artifacts++; break;
      case "tool": used.toolCalls++; break;
      case "turn":
        if (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0) used.tokens += tokens;
        break;
      case "harness.start":
        if (typeof invocation === "string") invocations.add(invocation);
        break;
      case "harness.end":
        if (typeof invocation === "string") invocations.delete(invocation);
        break;
      case "call.start":
        if (typeof call === "string" && typeof invocation === "string") calls.set(call, { invocation, call });
        break;
      case "call.end":
        if (typeof call === "string" && calls.get(call)?.invocation === invocation) calls.delete(call);
        break;
    }
  }
  return {
    type: "run.end", run: last.run, at, status: "interrupted", lastObservedAt: last.at, partial: true, ...used,
    unfinishedInvocations: [...invocations], unfinishedCalls: [...calls.values()],
  };
}
