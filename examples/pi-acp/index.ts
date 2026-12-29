import { realpathSync } from "node:fs";
import { serve } from "../../lib/acp/index.ts";
import { piRpc } from "../../lib/pi-rpc/index.ts";

export { createAgent, serve } from "../../lib/acp/index.ts";
export { piRpc } from "../../lib/pi-rpc/index.ts";
export * from "../../lib/agent-session.ts";

/** Serve a trusted project's own Pi launcher over ACP on stdin and stdout. */
export async function servePiAcp({ cwd, command }: { cwd: string; command: string[] }): Promise<void> {
  const root = realpathSync(cwd);
  const backend = piRpc({ command });
  await serve({
    name: backend.name,
    async open(request) {
      // T3 discovers models from its service directory. Avoid registering a second
      // copy of this role or running any prompt during that probe.
      if (request.clientName === "t3-code-provider-test" && !request.resume) {
        const probe = piRpc({ command: [...command, "--no-extensions"] });
        const session = await probe.open({ ...request, cwd: root, emit() {} });
        return { ...session, async prompt() { throw new Error("Discovery is read-only."); } };
      }
      // Loading project extensions executes local code. Only the operator chooses that checkout.
      if (request.cwd !== root) throw new Error("Open the project configured with --cwd.");
      return backend.open(request);
    },
  });
}
