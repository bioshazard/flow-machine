import type { Activity } from "../../../lib/agent-session.ts";
import type { Outcome } from "../../application/ports.ts";

// The pool owns one background session until its queue drains. Its children
// keep their own tools and context windows, including after the parent idles.
export function researchActivity(emit: (event: Activity) => void, background: () => boolean) {
  function start(remaining: number) {
    const id = crypto.randomUUID();
    const tool = { type: "tool" as const, id: crypto.randomUUID(), childId: id };
    let found = 0;
    let status: Outcome["status"] = "completed";
    const title = (left: number, done: number) => `Research · ${done} of ${done + left} finished`;
    emit({ type: "child", id, status: "running", background: background(), group: true, kind: "search",
      title: "Research the decision map", question: "Investigate the open questions and collect cited findings." });
    emit({ ...tool, status: "running", name: "flow.research", title: title(remaining, 0) });
    return {
      id,
      finish(outcome: Outcome) {
        if (outcome.status === "failed" || status === "completed") status = outcome.status;
        if ("research" in outcome && outcome.research === "found") found++;
      },
      update(left: number, done: number) {
        emit({ ...tool, status: "progress", title: title(left, done) });
        if (left) return;
        emit({ ...tool, status });
        if (status !== "completed") return emit({ type: "child", id, status });
        const open = done - found;
        const report = [found + (found === 1 ? " cited answer" : " cited answers"), open && open + " still open",
          "See `/research` for notes."].filter(Boolean).join(" · ");
        emit({ type: "child", id, status, report });
      },
    };
  }

  let group: ReturnType<typeof start> | undefined;
  return {
    get current() { return group; },
    onResearchQueue(remaining: number, finished: number) {
      if (group) group.update(remaining, finished);
      else if (remaining) group = start(remaining);
      if (!remaining) group = undefined;
    },
  };
}
