import type { Activity } from "../../../lib/agent-session.ts";
import { executionScope } from "../../../lib/runshape/sdk/index.ts";
import { buildStatus } from "../../application/build-status.ts";
import type { State, Step, Worker } from "../../application/ports.ts";

export function buildActivity(emit: (event: Activity) => void, display: (state: State) => string) {
  const workers = new Set<Worker>();
  const steps = new Map<symbol, Step>();
  let id: string | undefined;
  const session = executionScope<State>(() => {
    const child = id = crypto.randomUUID();
    emit({ type: "child", id: child, status: "running", background: true, kind: "other",
      title: "Build approved changes", question: "Implement the approved work, integrate it locally and check the result." });
    return result => {
      id = undefined;
      if (result.status === "completed") {
        const report = display(result.value);
        emit({ type: "message", text: report });
        emit({ type: "child", id: child, status: "completed", report });
      } else {
        emit({ type: "child", id: child, status: result.status });
        if (result.status === "failed") emit({ type: "message",
          text: "The build stopped unexpectedly. Use `/status` to inspect the last checkpoint." });
      }
    };
  });
  return {
    session, workers, steps,
    get id() { return id; },
    status(state: State) {
      return buildStatus(state, workers, steps.values()) + (session.pausing
        ? " Pausing after current work finishes. Use `/stop` to interrupt it."
        : " Use `/pause` to finish current work or `/stop` to interrupt it.");
    },
  };
}
