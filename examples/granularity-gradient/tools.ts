import type { AgentTool } from "@earendil-works/pi-agent-core";
import { CodemodeSandbox, renderDeclarations } from "@earendil-works/pi-codemode";
import { obj, str } from "@earendil-works/pi-schema";
import { commands, validate, type Backlog } from "./gradient.ts";

const parameters = obj({ code: str({ minLength: 1 }) });

// A script gets a private copy. Only a successful batch can replace the working draft.
export function stagingArea(original: Backlog) {
  let staged = original;
  let inspected = false;
  let lastSucceeded = false;
  const tool: AgentTool<typeof parameters> = {
    name: "codemode",
    label: "Maintain backlog",
    description: [
      "Run a JavaScript async function body. Await tools.list({}) first. Use return or text() to see results.",
      "All edits in a failed script are discarded. Successful edits remain staged until the final decision.",
      renderDeclarations({ tools: commands([]) }),
    ].join("\n"),
    parameters,
    async execute(_id, { code }, signal) {
      lastSucceeded = false;
      const draft = structuredClone(staged);
      const sandbox = new CodemodeSandbox({
        tools: commands(draft),
        timeoutMs: 5_000,
        memoryLimitBytes: 16 * 1024 * 1024,
      });
      try {
        const result = await sandbox.execute(code, { signal });
        if (!result.ok) throw new Error(result.error.message);
        if (result.calls.some(call => call.status !== "ok")) throw new Error("A backlog operation failed.");
        signal?.throwIfAborted();
        validate(draft);
        const content = [...result.output];
        if (result.value !== undefined) content.push({ type: "text", text: JSON.stringify(result.value) });
        if (!content.length) content.push({ type: "text", text: "Script succeeded." });
        inspected ||= result.calls.some(call => call.name === "list");
        staged = draft;
        lastSucceeded = true;
        return { content, details: undefined };
      } finally {
        await sandbox.close();
      }
    },
  };
  return {
    tool,
    proposal() {
      if (!inspected || !lastSucceeded) throw new Error("Planner must inspect the backlog and finish with a successful script.");
      return staged;
    },
  };
}
