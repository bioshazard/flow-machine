import { digest } from "../core/index.ts";

type Outcome = "completed" | "failed" | "cancelled";
export type FinishCall = (status: Outcome, response?: unknown, report?: string) => void;
type Call =
  | { kind: "model"; model: string }
  | { kind: "tool"; name?: string; policy: "allowed" | "denied" }
  | { kind: "gate"; gate: string };

// One ledger per harness invocation. Providers and tools never supply trace IDs.
export function calls(span: (type: string, fields: Record<string, unknown>, report?: string) => void) {
  const pending = new Map<string, Call["kind"]>();

  function end(call: string, status: Outcome | "denied" | "exhausted" | "unknown", response?: unknown, report?: string) {
    const kind = pending.get(call);
    if (!kind) return;
    const result = response === undefined ? {} : { response: digest(response) };
    pending.delete(call);
    span("call.end", { call, kind, status, ...result }, kind === "tool" ? report : undefined);
  }

  function start(details: Call, request?: unknown) {
    const call = crypto.randomUUID();
    const input = request === undefined ? {} : { request: digest(request) };
    span("call.start", { call, ...details, ...input });
    pending.set(call, details.kind);
    const finish: FinishCall = (status, response, report) => end(call, status, response, report);
    return { call, finish };
  }

  return {
    start,
    deny(name: string | undefined, request: unknown) {
      const { call } = start({ kind: "tool", policy: "denied", ...(name && { name }) }, request);
      end(call, "denied");
    },
    // Never guess attribution if a host has parallel model requests.
    modelCall() {
      let current: string | undefined;
      for (const [call, kind] of pending) {
        if (kind !== "model") continue;
        if (current) return {};
        current = call;
      }
      return current ? { call: current } : {};
    },
    close(status: Outcome | "exhausted") {
      for (const call of pending.keys()) end(call, status === "completed" ? "unknown" : status);
    },
  };
}
