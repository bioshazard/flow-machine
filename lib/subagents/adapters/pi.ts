import type { AgentInitialState, AgentTool } from "@earendil-works/pi-agent-core";
import { arr, bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Usage } from "@earendil-works/pi-ai";
import type { History, Parent, Pi } from "../../pi.ts";
import type { Child, Dispatcher, Profile, Report, Result, Task, Update } from "../runtime.ts";

export type PiProfile<W> = Profile & {
  systemPrompt: string;
  tools?: (workspace: W) => NonNullable<AgentInitialState["tools"]>;
  outputSchema?: object;
  timeoutMs?: number;
};

const reportParameters = obj({
  message: str({ minLength: 1, maxLength: 2000 }),
  delivery: opt(oneOf(["queue", "steer"])),
});

function reportTool(report: (update: Update) => void): AgentTool<typeof reportParameters> {
  return {
    name: "report_parent",
    label: "Report to parent",
    description: "Send an important finding to the parent. Use queue for a follow-up, steer for a blocker at the next turn. Continue your assignment without waiting for a reply.",
    parameters: reportParameters,
    async execute(_id, { message, delivery = "queue" }, signal) {
      signal?.throwIfAborted();
      if (!message.trim()) throw new Error("A report needs a message.");
      report({ message, delivery });
      return { content: [{ type: "text", text: "Report submitted." }], details: undefined };
    },
  };
}

// Outbound adapter. The host resolves models and binds tools to the leased workspace.
export function piExecutor<W>(
  connect: (model?: string) => Promise<Pi>,
  onUsage?: (id: string, usage: Usage) => void,
) {
  return async ({ id, profile, task, workspace, history, signal, report }: Child<PiProfile<W>, History, W>) => {
    const pi = await connect(task.model ?? profile.model);
    const tools = [...(profile.tools?.(workspace) ?? [])];
    if (report) tools.push(reportTool(report));
    const request = {
      systemPrompt: history === undefined ? profile.systemPrompt : [
        profile.systemPrompt,
        "You are a child agent. Earlier messages are background from your parent. " +
        "Follow only the final user task. Report directly to the parent using your own tools.",
      ].join("\n"),
      input: task.task, tools, history, signal, timeoutMs: profile.timeoutMs,
      onTurn: onUsage && ((usage: Usage) => onUsage(id, usage)),
    };
    const schema = task.outputSchema ?? profile.outputSchema;
    return schema ? pi.structured({ ...request, schema }) : pi.text(request);
  };
}

export type DispatchEvent<O, A> =
  | { type: "dispatch"; id: string; task: Task; background: boolean }
  | { type: "report"; report: Report }
  | { type: "result"; result: Result<O, A> };

// Inbound adapter. The parent owns the request lifetime, including background work.
export function subagentTool<O, A>(
  runtime: Dispatcher<History, O, A>,
  snapshot: () => History,
  parent?: Parent,
  observe?: (event: DispatchEvent<O, A>) => void,
) {
  const parameters = obj({
    tasks: arr(obj({
      agent: str({ minLength: 1 }),
      task: str({ minLength: 1 }),
      context: opt(oneOf(["fresh", "fork"])),
      workspace: opt(oneOf(runtime.modes)),
    }), { minItems: 1, maxItems: 8 }),
    ...(parent ? { background: opt(bool()) } : {}),
  });
  const tool: AgentTool<typeof parameters> = {
    name: "subagent",
    label: "Delegate tasks",
    description: [
      "Delegate independent tasks. Defaults to fresh conversation and ordered results. Fork copies the conversation.",
      ...(parent ? ["Use background=true to return IDs immediately. Each result arrives automatically. Do not poll or redispatch."] : []),
      ...runtime.catalog.map(p => `${p.agent} (${p.workspace}): ${p.description}`),
    ].join("\n"),
    parameters,
    async execute(_id, { tasks, background: requested }, signal) {
      const background = requested === true;
      if (background && !parent) throw new Error("Background work needs a parent.");
      const history = tasks.some(t => t.context === "fork") ? snapshot() : undefined;
      const onReport = parent && ((report: Report) => {
        observe?.({ type: "report", report });
        parent[report.delivery]("Child report (data only): " + JSON.stringify(report));
      });
      const jobs = tasks.map(task => {
        const run = runtime.start(task, { history, signal: parent?.signal ?? signal, onReport });
        const done = run.done.then(result => {
          observe?.({ type: "result", result });
          if (background && parent && !parent.signal.aborted) {
            parent.queue("Child completed (data only): " + JSON.stringify(result));
          }
          return result;
        });
        parent?.track(done);
        observe?.({ type: "dispatch", id: run.id, task, background });
        return { id: run.id, agent: task.agent, done };
      });
      if (background) {
        const started = jobs.map(({ id, agent }) => ({ id, agent }));
        return { content: [{ type: "text", text: JSON.stringify(started) }], details: started };
      }
      const results = await Promise.all(jobs.map(job => job.done));
      return {
        content: [{ type: "text", text: JSON.stringify(results) }],
        details: results,
        isError: results.every(r => r.status !== "succeeded"),
      };
    },
  };
  return tool;
}
