import { createFauxCore, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { createPi } from "../../lib/index.ts";
import { piExecutor } from "../adapters/pi.ts";
import type { Command } from "../application/ports.ts";
import { open } from "../compose.ts";
import type { project } from "./subscriptions.ts";

export function rehearsal({ repo, dir }: ReturnType<typeof project>, projected = false, check = ["true"]) {
  const provider = createFauxCore({ models: [{ id: "faux-1", reasoning: true }] });
  const requests: { start: boolean; prompt: string; tools: string[]; history: string }[] = [];
  async function turn(command: Command) {
    const executor = piExecutor(repo, async () => createPi(provider.getModel(), (model, context, options) => {
      const { messages } = context;
      requests.push({
        start: messages.at(-1)?.role === "user", prompt: getCurrentSystemPrompt(messages),
        tools: getCurrentTools(messages).map(tool => tool.name),
        history: JSON.stringify(messages.filter(m => m.role !== "system")),
      });
      return provider.streamSimple(model, context, options);
    }), check, [], async () => "logic-prototype.html");
    // Reopen with the opposite default. The effort must keep its original policy.
    const resume = requests.length > 0;
    const app = open({ repo, dir, id: "cancel", check, executor, resume,
      tuning: projected !== resume ? { planning: "projected" } : undefined });
    try { return await app.turn(command); }
    finally { app.close(); executor.close(); }
  }
  return { provider, requests, turn };
}
