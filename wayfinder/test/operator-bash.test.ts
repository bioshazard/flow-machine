import { expect, spyOn, test } from "bun:test";
import { contentText, createFauxCore, fauxAssistantMessage as reply, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import * as pi from "../../lib/index.ts";
import { open } from "../compose.ts";
import { project } from "./subscriptions.ts";

test("the operator can inspect an unverified UI in its own checkout and permission is checked again after reconnect", async () => {
  using p = project();
  const provider = createFauxCore({ models: [{ id: "offline", reasoning: true }] });
  const tools: string[][] = [];
  const results: string[] = [];
  using connection = spyOn(pi, "createWorkflowPi").mockImplementation(async () =>
    pi.createPi(provider.getModel(), (model, context, options) => {
      tools.push(getCurrentTools(context.messages).map(tool => tool.name));
      const last = context.messages.at(-1);
      if (last?.role === "toolResult" && last.toolName === "bash") results.push(contentText(last.content));
      return provider.streamSimple(model, context, options);
    }));
  const command = "pwd && cat index.html";
  const inspect = () => reply(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
  const answer = (value: object) => reply(JSON.stringify(value));
  provider.setResponses([
    answer({ kind: "prototype-ui", text: "Compare two cancellation screens.", testing: [], notes: [] }),
    reply(fauxToolCall("write", { path: "index.html", content: '<main data-prototype="__PROTOTYPE__">Undo</main>' }),
      { stopReason: "toolUse" }),
    answer({ route: "/", command: "bun serve.ts", variants: [{ key: "A", name: "Compact" }, { key: "B", name: "Expanded" }] }),
    inspect(), answer({ kind: "explain", text: "The demo includes Undo." }),
    inspect(), answer({ kind: "explain", text: "Permission denied." }),
  ]);
  const requests: string[][] = [];
  const options = {
    repo: p.repo, dir: p.dir, id: "demo", model: "faux/offline", check: ["true"],
    async authorizeCommand(argv: readonly string[]) {
      requests.push([...argv]);
      return requests.length === 1;
    },
  };
  const session = open(options);
  try {
    const { prototype } = await session.turn({ type: "say", text: "Show two ways to cancel." });
    const checkout = session.prototypePath!(prototype!.artifact!, "ui")!;
    expect(tools[0]).toContain("bash");
    const worker = tools.find(names => names.includes("write"));
    expect(worker).toBeDefined();
    expect(worker).not.toContain("bash");
    expect(requests).toHaveLength(0);
    const inspected = await session.turn({ type: "say", text: "Check the working directory and read the demo page." });
    expect(requests[0].at(-1)).toContain(checkout);
    expect(requests[0].at(-1)).toContain(command);
    expect(results[0]).toContain(checkout);
    expect(results[0]).toContain("Undo</main>");
    expect(inspected.prototype).toEqual(prototype);
    expect(inspected.discussion?.[1].text).toBe("The demo includes Undo.");
  } finally { await session.close(); }

  const resumed = open({ ...options, resume: true });
  try {
    const state = await resumed.turn({ type: "say", text: "Check the same page again." });
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(results[1]).toContain("permission denied");
    expect(results[1]).not.toContain("Undo</main>");
    expect(state.phase).toBe("prototype");
    expect(state.prototype?.verified).toBeUndefined();
    expect(state.approved).toBeUndefined();
    expect(p.git("status", "--porcelain")).toBe("");
  } finally { await resumed.close(); }
});
