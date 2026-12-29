import { expect, test } from "bun:test";
import { MissingSession, type Activity, type Prompt } from "../agent-session.ts";
import { piRpc } from "./index.ts";

// A real subprocess with no provider, user profile or repository access.
const fixture = String.raw`
const sessionId = Bun.argv[Bun.argv.indexOf("--session-id") + 1];
const send = packet => console.log(JSON.stringify(packet));
const model = { provider: "mock", id: "text", name: "Text", input: ["text"] };
const assistant = {role:"assistant",content:[{ type:"text", text:"plain\u2028text" }]};
for await (const line of console) {
  if (!line.trim()) continue;
  const {id, type, message, images, provider, modelId, cancelled, confirmed} = JSON.parse(line);
  const ok = data => send({ type:"response", id, success:true, data });
  if (type === "get_state") setTimeout(() => ok({ sessionId, model, sessionFile:process.env.FIXTURE_FILE }), 8);
  if (type === "get_available_models") ok({models:[model, {...model, id:"vision",input:["image"]}]});
  if (type === "get_commands") ok({commands:[{name:"wait",description:"Wait"}]});
  if (type === "get_messages") ok({messages:[{role:"user",content:"Earlier"}, {role:"toolResult"}, assistant]});
  if (type === "set_model") {
    if (provider !== "mock" || modelId !== "vision") process.exit(3);
    ok();
  }
  if (type === "prompt") {
    if (message === "exit") process.exit(4);
    if (message === "/wait") {
      ok({disposition:"handled"});
      setTimeout(() => { send({type:"message_end", message:assistant}); send({type:"agent_settled"}); }, 20);
      continue;
    }
    if (message === "confirm") {
      send({type:"extension_ui_request", id, method:"confirm", title:"Approval", message:"Proceed?"});
      continue;
    }
    ok({disposition:"started"});
    if (message === "hang") continue;
    if (message === "fail") {
      send({type:"message_end", message:{...assistant, content:[], stopReason:"error", errorMessage:"Unavailable"}});
    } else {
      if (images[0]?.type !== "image") process.exit(5);
      send({type:"tool_execution_start", toolCallId:"tool", toolName:"read"});
      send({type:"tool_execution_end", toolCallId:"tool", isError:false});
      send({type:"message_update", assistantMessageEvent:{ type:"text_delta", delta:"plain\u2028text"}});
      send({type:"message_end", message:assistant});
    }
    send({type:"agent_end"});
    send({type:"agent_settled"});
  }
  if (type === "extension_ui_response") {
    send({type:"extension_ui_request", method:"notify", message:cancelled?"cancelled":String(confirmed)});
    ok({disposition:"handled"});
  }
  if (type === "abort") { send({type:"agent_settled", aborted:true}); ok(); }
}
`;

function chat() {
  const events: Activity[] = [], writes: string[] = [];
  const controller = new AbortController(), wake = Promise.withResolvers<void>();
  const options = { id: crypto.randomUUID(), cwd: process.cwd(), resume: false, signal: controller.signal,
    emit: (activity: Activity) => { events.push(activity); if (activity.type === "message") wake.resolve(); } };
  const turn = (input: string): Prompt => ({ input, images: [], signal: controller.signal, write: text => writes.push(text) });
  return { options, turn, controller, events, writes, wake };
}
const command = [process.execPath, "-e", fixture, "--"];

test("correlate out-of-order startup replies, replay visible content, stream once and deliver idle wakeups", async () => {
  const { options, events, turn, writes, wake } = chat();
  const session = await piRpc({ command, env: { FIXTURE_FILE: import.meta.path } }).open({ ...options, resume: true });
  try {
    expect(session.model).toBe("mock/text");
    expect(session.models[1].images).toBe(true);
    expect(session.commands[0].name).toBe("wait");
    expect(session.history).toEqual([{ role: "user", text: "Earlier" }, { role: "assistant", text: "plain\u2028text" }]);
    await session.setModel("mock/vision");
    expect(session.model).toBe("mock/vision");
    await session.prompt({ ...turn("chat"), images: [{ mimeType: "image/png", data: "MQ==" }] });
    expect(writes).toEqual(["plain\u2028text"]);
    expect(events.map(e => e.type)).toEqual(["tool", "tool"]);
    await session.prompt(turn("/wait"));
    await wake.promise;
    expect(events.at(-1)).toEqual({ type: "message", text: "plain\u2028text" });
  } finally { await session.close(); }
});

test("extension confirmation requires an interactive answer and model errors fail a turn", async () => {
  const { options, turn, writes } = chat();
  const session = await piRpc({ command }).open(options);
  try {
    await session.prompt(turn("confirm"));
    await session.prompt({ ...turn("confirm"), choose: async () => "yes" });
    expect(writes).toEqual(["cancelled\n", "true\n"]);
    await expect(session.prompt(turn("fail"))).rejects.toThrow("Unavailable");
  } finally { await session.close(); }
});

test("abort an active turn and reject pending requests if Pi exits", async () => {
  const { options, turn, controller } = chat();
  const session = await piRpc({ command }).open(options);
  try {
    const hung = session.prompt(turn("hang"));
    controller.abort();
    await expect(hung).rejects.toThrow("aborted");
    await expect(session.prompt({ ...turn("exit"), signal: new AbortController().signal })).rejects.toThrow("exited");
  } finally { await session.close(); }
});

test("an unsaved Pi session cannot silently replace a missing conversation", async () => {
  expect(() => piRpc({ command: ["pi", "--session", "other"] })).toThrow("session identity");
  await expect(piRpc({ command }).open({ ...chat().options, resume: true })).rejects.toThrow(MissingSession);
});
