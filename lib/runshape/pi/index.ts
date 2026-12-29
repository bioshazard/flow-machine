import type { AgentInitialState, AgentTool } from "@earendil-works/pi-agent-core";
import type { History, Pi } from "../../pi.ts";
import {
  assertContextPolicy, assertToolGrants, contextPolicyOf, loadSkillTool, readSkill, systemPrompt, type Harness,
} from "../core/index.ts";
import { abortable, type Hooks } from "../sdk/index.ts";

// Pi may leave optional fields explicitly undefined. Digest only the JSON
// representation of model-visible data, omitting host details and credentials.
function payload(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

// Hosts opt in by supplying this tool alongside their other implementations.
export function skillReader(h: Harness): AgentTool<typeof loadSkillTool.parameters> {
  return {
    ...loadSkillTool, label: "Load skill",
    async execute(_id, args) {
      if (!args || typeof args !== "object" || !("name" in args) || typeof args.name !== "string") {
        throw new Error("Expected a skill name.");
      }
      const text = readSkill(h, "available", args.name);
      return { content: [{ type: "text", text }], details: undefined };
    },
  };
}

// The release can select a subset of host tools. It cannot supply executable
// code, inherit tools through history, or add a delegation capability.
export async function executePi<S extends object>(h: Harness, hooks: Hooks, request: {
  connect(model: string): Promise<Pi>;
  schema: S;
  input: unknown;
  history?: History;
  manualSkill?: string;
  tools?: AgentInitialState["tools"];
  usage?(tokens: number): void;
}) {
  const policy = contextPolicyOf(h);
  assertContextPolicy(policy, { inheritance: "fork", projection: [] });
  if (typeof h.model !== "string") throw new Error("Pi Agent Core requires a resolved model.");
  if (h.delegates.length) throw new Error("This executor has no delegation broker.");
  const history = policy.inheritance === "fork" ? request.history : undefined;
  if (policy.inheritance === "fork" && !history) throw new Error("Missing fork history.");
  const host = request.tools ?? [];
  assertToolGrants(h.tools, host.map(({ name, description, parameters }) => ({ name, description, parameters })));
  const prompt = systemPrompt(h, request.manualSkill);
  const pending = new Set<Promise<unknown>>();
  const tools = h.tools.map(({ name, description }) => {
    const tool = host.find(t => t.name === name)!;
    return {
      ...tool, description,
      async execute(...args: Parameters<typeof tool.execute>) {
        hooks.signal.throwIfAborted();
        const finish = hooks.tool(name, payload(args[1]));
        let call;
        try {
          call = tool.execute(...args);
          pending.add(call);
          const result = await call;
          if (!hooks.signal.aborted) finish(result.isError ? "failed" : "completed", payload(result.content ?? []));
          return result;
        } catch (error) {
          if (!hooks.signal.aborted) finish("failed");
          throw error;
        } finally {
          if (call) pending.delete(call);
        }
      },
    };
  });
  hooks.signal.throwIfAborted();
  const pi = await abortable(request.connect(h.model), hooks.signal);
  hooks.signal.throwIfAborted();
  const reply = pi.structured({
    systemPrompt: prompt,
    reasoning: h.reasoning,
    promptCacheKey: hooks.promptCacheKey,
    history,
    input: JSON.stringify(request.input), schema: request.schema, tools,
    signal: hooks.signal, timeoutMs: h.limits.wallMs,
    onRequest(messages) {
      const finish = hooks.model(payload({
        messages: messages.map(message => {
          const { role, content } = message;
          if (role === "toolResult") return { role, content, toolCallId: message.toolCallId, isError: message.isError };
          return { role, content };
        }),
        tools: h.tools, schema: request.schema, reasoning: h.reasoning,
      }));
      return ({ usage, stopReason, content }, context) => {
        hooks.signal.throwIfAborted();
        const { totalTokens, input, output, cacheRead, cacheWrite } = usage;
        request.usage?.(totalTokens);
        hooks.turn(totalTokens, { input, output, cacheRead, cacheWrite }, context);
        const status = stopReason === "stop" || stopReason === "toolUse" ? "completed"
          : stopReason === "aborted" ? "cancelled" : "failed";
        finish(status, payload(content));
      };
    },
  });
  try {
    return await abortable(reply, hooks.signal);
  } finally {
    // The provider may ignore cancellation. Let admitted tools finish before
    // their host collects artifacts and releases the workspace.
    await Promise.allSettled(pending);
  }
}
