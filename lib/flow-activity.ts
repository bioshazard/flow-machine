import { AsyncLocalStorage } from "node:async_hooks";
import type { Activity } from "./agent-session.ts";
import type { ToolDisplay, Trace } from "./runshape/sdk/index.ts";

type Start = Extract<Activity, { type: "tool"; status: "running" }>;
type Finish = (status: "completed" | "failed" | "cancelled", report?: string) => void;
type Labels = {
  harness: Record<string, string>;
  tool: Record<string, Pick<Start, "title" | "kind">>;
};

// The tool adapter selects safe display fields independently of the trace.
// Never try to reconstruct tool arguments from an event.
export function flowActivity(emit: (activity: Activity) => void, labels: Labels) {
  const child = new AsyncLocalStorage<{ id: string; tools: Labels["tool"]; label?: string }>();
  const active = new Map<string, Finish>();
  const owners = new Map<string, string | undefined>();

  function start(id: string, name: string, title: string, kind: Start["kind"] = "other", display?: ToolDisplay): Finish {
    // Capture the owner at start. The completion can arrive on another
    // async chain (in particular when the SDK closes an aborted call).
    const owner = child.getStore();
    const address = { id, childId: owner?.id };
    if (owner?.label) title = owner.label + " · " + title;
    emit({ type: "tool", ...address, status: "running", name, title, kind,
      ...(display?.input && { input: display.input }) });
    return (status, report) => emit({ type: "tool", ...address, status, ...(display && report && { report }) });
  }

  function trace(event: Trace, display?: ToolDisplay | string) {
    const { type, slot, invocation, name, kind, call, status } = event;
    if (type === "harness.start" && typeof invocation === "string" && typeof slot === "string") {
      // A model response can arrive outside the async scope that requested it.
      owners.set(invocation, child.getStore()?.id);
      // A worker already has its own visible lifetime around the invocation.
      if (!child.getStore() && Object.hasOwn(labels.harness, slot)) {
        active.set(invocation, start(invocation, "flow." + slot, labels.harness[slot]));
      }
    } else if (type === "turn" && typeof invocation === "string" && owners.has(invocation)) {
      const { contextUsed: used, contextSize: size } = event;
      if (typeof used === "number" && typeof size === "number") {
        emit({ type: "context", childId: owners.get(invocation), used, size });
      }
    } else if (type === "tool" && typeof call === "string" && typeof name === "string") {
      const tools = child.getStore()?.tools ?? labels.tool;
      const label = Object.hasOwn(tools, name) ? tools[name] : undefined;
      const detail = typeof display === "object" ? display : undefined;
      const title = detail?.title ?? label?.title;
      if (title) active.set(call, start(call, name, title, label?.kind, detail));
    } else if (type === "harness.end" || (type === "call.end" && kind === "tool")) {
      const id = type === "harness.end" ? invocation : call;
      if (typeof id !== "string") return;
      if (type === "harness.end") owners.delete(id);
      const finish = active.get(id);
      active.delete(id);
      finish?.(status === "completed" || status === "cancelled" ? status : "failed",
        typeof display === "string" ? display : undefined);
    }
  }

  return {
    trace,
    currentChild: () => child.getStore()?.id,
    step: (key: string, title: string) => start(crypto.randomUUID(), "flow." + key, title),
    within: <T>(id: string, run: () => T, overrides?: Labels["tool"], label?: string) =>
      child.run({ id, tools: overrides ? { ...labels.tool, ...overrides } : labels.tool, label }, run),
  };
}
