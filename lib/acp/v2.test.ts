import { expect, test } from "bun:test";
import { client, ContentBlock, ndJsonStream, SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { createAgent } from "./index.ts";

test("v2 keeps adjacent chunks together and starts a new reply after forms and progress", async () => {
  const input = new TransformStream<Uint8Array>(), output = new TransformStream<Uint8Array>();
  createAgent({
    name: "test",
    async open({ emit }) {
      return {
        models: [{ id: "test", name: "Test", images: false }], model: "test", history: [], commands: [],
        async setModel() {}, abort() {}, close() {},
        async prompt({ write, choose }) {
          write("Draft");
          emit({ type: "context", used: 123, size: 1_000 });
          write(" ready");
          await choose!("Approve?", [{ value: "yes", label: "Approve" }]);
          write("Approved");
          emit({ type: "message", text: "Checking" });
          write("Review");
          write(" complete");
          emit({ type: "tool", id: "step", status: "running", title: "Check changes" });
          emit({ type: "tool", id: "step", status: "completed" });
          write("Checked");
        },
      };
    },
  }).connect(ndJsonStream(output.writable, input.readable));
  const idle = Promise.withResolvers<void>();
  const messages = new Map<string, string>();
  const peer = client()
    .onRequest("elicitation/create", () => ({ action: "accept", content: { decision: "yes" } }))
    .onNotification("session/update", ({ params: { update } }) => {
      if (SessionUpdate.isAgentMessageChunk(update) && update.content.type === "text") {
        messages.set(update.messageId, (messages.get(update.messageId) ?? "") + update.content.text);
      }
      if (SessionUpdate.isAgentMessage(update) && update.content && ContentBlock.isText(update.content[0])) {
        messages.set(update.messageId, update.content[0].text);
      }
      if (SessionUpdate.isStateUpdate(update) && update.state === "idle" && update.stopReason) idle.resolve();
    })
    .connect(ndJsonStream(input.writable, output.readable));
  try {
    await peer.agent.request("initialize", { protocolVersion: 2, info: { name: "test", version: "1" },
      capabilities: { elicitation: { form: {} } } });
    const { sessionId } = await peer.agent.request("session/new", { cwd: process.cwd() });
    await peer.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Start" }] });
    await idle.promise;
    expect([...messages.values()]).toEqual(["Draft ready", "Approved", "Checking", "Review complete", "Checked"]);
  } finally { peer.close(); }
});
