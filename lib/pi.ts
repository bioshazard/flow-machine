import { Agent, type AgentInitialState, type AgentMessage, type StreamFn } from "@earendil-works/pi-agent-core";
import {
  contentText, getCurrentSystemPrompt, getSupportedThinkingLevels,
  type AssistantMessage, type Message, type Model, type Usage,
} from "@earendil-works/pi-ai";
import { calculateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { compile, type Static } from "@earendil-works/pi-schema";

export type History = readonly Message[];
// Only replay a trusted transcript from the same session. The host decides
// whether to commit the staged exchange with its workflow checkpoint.
type Continuation = { messages: History; stage(messages: History): void };
type Tools = NonNullable<AgentInitialState["tools"]>;
export type Parent = {
  signal: AbortSignal;
  steer(text: string): void;
  queue(text: string): void;
  track(work: Promise<unknown>): void;
};
export type TurnListener = (usage: Usage, snapshot: () => History) => void;
type ReplyListener = (reply: AssistantMessage, context?: { used: number; size: number }) => void;

// The last measured projection includes cached tokens. Tool results and any
// changes to the next prompt are measured only when that request completes.
function contextUsage(reply: AssistantMessage, size: number) {
  if (reply.stopReason !== "stop" && reply.stopReason !== "toolUse") return;
  const used = calculateContextTokens(reply.usage);
  if (Number.isSafeInteger(used) && Number.isSafeInteger(size) && used > 0 && used <= size) return { used, size };
}

type Request = {
  systemPrompt: string;
  reasoning?: AgentInitialState["thinkingLevel"];
  promptCacheKey?: string;
  input: string;
  signal: AbortSignal;
  history?: History;
  tools?: Tools | ((snapshot: () => History, parent: Parent) => Tools);
  // Observe the normalized transcript and meter the reply before tools run.
  // Turn snapshots include tool results.
  onRequest?(messages: History): ReplyListener;
  onUsage?(usage: Usage): void;
  onTurn?: TurnListener;
  // Before each valid tool call and after each batch, a host may end
  // collection and request one last reply with all tools withdrawn.
  finishAfterTools?(usage: { toolCalls: number; tokens: number }): string | undefined;
  timeoutMs?: number;
};
export type Pi = ReturnType<typeof createPi>;

function requestJson(payload: unknown, schema: object, provider: string, key?: string) {
  if (!payload || typeof payload !== "object") throw new Error("Missing Pi request");
  if (provider === "zai") return { ...payload, response_format: { type: "json_object" } };
  const text = "text" in payload && typeof payload.text === "object" ? payload.text : {};
  return {
    ...payload,
    ...(key && { prompt_cache_key: key }),
    text: {
      ...text,
      format: { type: "json_schema", name: "result", strict: true, schema },
    },
  };
}

// A fork receives the conversation, never the parent's authority. The assistant
// requesting delegation has no tool result yet. Do not replay dangling calls.
function conversation(messages: readonly AgentMessage[]): Message[] {
  const completed = new Set(messages.flatMap(m => m.role === "toolResult" ? [m.toolCallId] : []));
  const calls = new Set<string>();
  const history: Message[] = [];
  for (const message of messages) {
    if (message.role === "user") history.push(message);
    if (message.role === "assistant") {
      const content = message.content.filter(part => part.type === "text" ||
        (part.type === "toolCall" && completed.has(part.id)));
      if (!content.length) continue;
      for (const part of content) if (part.type === "toolCall") calls.add(part.id);
      const { role, api, provider, model, usage, stopReason, timestamp } = message;
      history.push({ role, api, provider, model, usage, stopReason, timestamp, content });
    }
    if (message.role === "toolResult" && calls.delete(message.toolCallId)) {
      const { role, toolCallId, toolName, content, isError, timestamp } = message;
      history.push({ role, toolCallId, toolName, content, isError, timestamp });
    }
  }
  return structuredClone(history);
}

function resume(messages: History, harness: string): Message[] {
  const first = messages[0];
  const last = messages.at(-1);
  if (messages.length && (first.role !== "system" || typeof first.sections?.harness !== "string" ||
    last?.role !== "assistant" || last.stopReason !== "stop")) {
    throw new Error("Expected a completed Pi session transcript.");
  }
  // Pi replaces named sections and records changes to the current tool set.
  // Preserve signed provider blocks and avoid repeating unchanged instructions.
  const history = structuredClone([...messages]);
  if (!history.length || getCurrentSystemPrompt(history) !== harness) {
    history.push({ role: "system", content: "", sections: { harness }, timestamp: Date.now() });
  }
  return history;
}

// Child work belongs to a request, not to any single Agent.prompt() turn.
// A report can arrive while Pi is running or after it has drained both queues.
function inbox(signal: AbortSignal, timeoutMs = 60_000) {
  const close = new AbortController();
  const deadline = AbortSignal.any([signal, close.signal, AbortSignal.timeout(timeoutMs)]);
  const pending = new Set<Promise<unknown>>();
  let wake: (() => void) | undefined;
  let active: Agent | undefined;
  const initial: [string, boolean][] = [];
  function send(text: string, steer: boolean) {
    deadline.throwIfAborted();
    if (!active) { initial.push([text, steer]); return; }
    const message = { role: "user" as const, content: text, timestamp: Date.now() };
    if (steer) active.steer(message);
    else active.followUp(message);
    wake?.();
  }
  const parent: Parent = {
    signal: deadline,
    steer: text => send(text, true),
    queue: text => send(text, false),
    track(work) {
      const tracked = work.catch(error => close.abort(error)).finally(() => {
        pending.delete(tracked);
        wake?.();
      });
      pending.add(tracked);
    },
  };
  async function prompt(agent: Agent, input: string, onReply?: ReplyListener) {
    active = agent;
    if (onReply) agent.subscribe(event => {
      if (event.type !== "message_end" || event.message.role !== "assistant" || deadline.aborted) return;
      try {
        onReply(event.message);
      } catch (error) {
        // Pi emits a synthetic failure message when a listener throws.
        close.abort(error);
        throw error;
      }
    });
    const abort = () => { agent.abort(); wake?.(); };
    deadline.addEventListener("abort", abort);
    try {
      deadline.throwIfAborted();
      for (const [text, steer] of initial) send(text, steer);
      await agent.prompt(input);
      while (true) {
        deadline.throwIfAborted();
        if (agent.state.errorMessage) throw new Error(agent.state.errorMessage);
        if (agent.hasQueuedMessages()) await agent.continue();
        else if (pending.size) await new Promise<void>(resolve => { wake = resolve; });
        else break;
        wake = undefined;
      }
      const last = agent.state.messages.at(-1);
      if (last?.role !== "assistant" || last.stopReason !== "stop") {
        throw new Error("Pi did not finish its reply.");
      }
      const answer = contentText(last.content);
      if (!answer.trim()) throw new Error("Pi returned an empty reply.");
      return answer;
    } finally {
      deadline.removeEventListener("abort", abort);
      close.abort();
      await Promise.allSettled(pending);
    }
  }
  return { parent, prompt };
}

export function createPi(model: Model<string>, streamFn: StreamFn) {
  const zai = model.provider === "zai";
  const name = zai ? "Z.AI" : "Codex";
  async function run(request: Request, schema?: object, continuation?: Continuation) {
    if (request.reasoning && !getSupportedThinkingLevels(model).includes(request.reasoning)) {
      throw new Error(`${model.provider}/${model.id} does not support ${request.reasoning} reasoning.`);
    }
    const { systemPrompt, input, signal, tools, history, timeoutMs, onRequest, onUsage, onTurn } = request;
    if (continuation && history) throw new Error("Cannot combine a fork with a session continuation.");
    // Z.AI requests a JSON object. Give it the schema and validate below.
    const instructions = zai && schema
      ? systemPrompt + "\n\nReturn a JSON object matching this schema for your final answer.\n" + JSON.stringify(schema)
      : systemPrompt;
    const messages = continuation ? resume(continuation.messages, instructions) : history && conversation(history);
    const { parent, prompt } = inbox(signal, timeoutMs);
    let agent: Agent | undefined;
    let finish: ReplyListener | undefined;
    const snapshot = (): History => conversation(agent?.state.messages ?? messages ?? []);
    const codex = model.provider === "openai-codex";
    const sessionId = codex && schema ? request.promptCacheKey : undefined;
    const granted = typeof tools === "function" ? tools(snapshot, parent) : tools;
    let toolCalls = 0, tokens = 0;
    let finalPrompt: string | undefined;
    let sentFinal = false;
    const checkFinish = () => finalPrompt ??= request.finishAfterTools?.({ toolCalls, tokens });
    agent = new Agent({
      initialState: {
        model, thinkingLevel: request.reasoning,
        systemPrompt: continuation ? undefined : instructions,
        messages,
        tools: granted,
      },
      // Pi uses sessionId for the Codex cache key and socket. Plain websocket
      // always sends the full prompt, without previous_response_id continuation.
      ...(sessionId && { sessionId, transport: "websocket" as const }),
      // Keep existing tool sets serial. When every grant declares a mode,
      // Pi serializes any batch containing a sequential call and orders replies.
      toolExecution: granted?.every(tool => tool.executionMode) ? "parallel" : "sequential",
      steeringMode: "all",
      followUpMode: "all",
      finishTurn: onTurn && (({ message }) => onTurn(message.usage, snapshot)),
      beforeToolCall: request.finishAfterTools && (async () => {
        // Reserve synchronously so a parallel batch cannot overshoot the limit.
        if (checkFinish() !== undefined) return { block: true, reason: "Collection finished." };
        toolCalls++;
      }),
      prepareNextTurnWithContext: request.finishAfterTools && (({ context, toolResults }) => {
        if (!toolResults.length) return;
        const content = checkFinish();
        if (content !== undefined) return {
          context: { ...context, tools: [] },
          messages: [{ role: "user", content, timestamp: Date.now() }],
        };
      }),
      streamFn(...args) {
        // Pi can request another turn after an aborted tool settles.
        parent.signal.throwIfAborted();
        if (sentFinal) throw new Error("Pi did not finish its tool-free reply.");
        sentFinal = finalPrompt !== undefined;
        finish = onRequest?.(args[1].messages);
        return streamFn(...args);
      },
      onPayload: schema ? payload => requestJson(payload, schema, model.provider, codex ? undefined : request.promptCacheKey) : undefined,
    });
    const answer = await prompt(agent, input, onRequest || onUsage || request.finishAfterTools ? reply => {
      // Pi can emit a synthetic failure outside a provider request.
      const listener = finish;
      finish = undefined;
      tokens += reply.usage.totalTokens;
      onUsage?.(reply.usage);
      listener?.(reply, contextUsage(reply, model.contextWindow));
    } : undefined);
    return { answer, messages: agent.state.messages };
  }

  return {
    async text(request: Request) {
      return (await run(request)).answer;
    },

    async structured<S extends object>(request: Request & { schema: S; continuation?: Continuation }): Promise<Static<S>> {
      const { answer, messages } = await run(request, request.schema, request.continuation);
      let result: unknown;
      try {
        result = JSON.parse(answer);
      } catch {
        throw new Error(`${name} returned invalid JSON.`);
      }
      if (!compile(request.schema).check(result)) {
        throw new Error(`${name} output did not match the result schema.`);
      }
      if (request.continuation) {
        request.signal.throwIfAborted();
        request.continuation.stage(messages);
      }
      return result;
    },
  };
}
