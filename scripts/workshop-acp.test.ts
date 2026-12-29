import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client as v1 } from "@agentclientprotocol/sdk";
import { client, ndJsonStream, SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";

const source = process.env.RECONCILE_WORKSHOP;

// Only use an explicitly trusted, installed Reconcile checkout. The launcher writes
// exercise records next to its own code, so even those run in a disposable clone.
function checkout(cwd: string) {
  const repo = realpathSync(source!);
  execFileSync("git", ["clone", "--quiet", "--no-local", "--depth=1", repo, cwd]);
  for (const dir of [".", "workshop", "packages/waits"]) {
    symlinkSync(join(repo, dir, "node_modules"), join(cwd, dir, "node_modules"));
  }
  // Preserve relative pnpm workspace links so the launcher finds the copied starter.
  for (const dir of ["workshop/scripts", "workshop/shared/own-loop"]) {
    cpSync(join(repo, dir, "node_modules"), join(cwd, dir, "node_modules"), { recursive: true, verbatimSymlinks: true });
  }
}

test.skipIf(!source)("Reconcile's Pi launcher streams through ACP, restores chat and wakes an idle session", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-acp-")), cwd = join(home, "repo");
  const replies: string[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const content = (await request.text()).includes("Durable wait ") ? "RESULT_PICKED_UP" : "CHAT_OK";
      replies.push(content);
      const body = [{ role: "assistant", content }, {}].map((delta, i) => {
        const choices = [{ index: 0, delta, finish_reason: i ? "stop" : null }];
        return "data: " + JSON.stringify({ id: "proof", object: "chat.completion.chunk", created: 1, model: "wait-proof", choices });
      });
      return new Response([...body, "data: [DONE]", ""].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
    },
  });
  try {
    checkout(cwd);
    const launch = () => Bun.spawn([process.execPath,
      join(import.meta.dir, "../examples/pi-acp/cli.ts"), "--cwd", cwd, "--",
      "node", join(cwd, "workshop/scripts/pi.ts"), "--exercise", "04.1", "--role", "a",
      "--approve", "--no-context-files", "--no-mcp", "--tools", "wait_condition",
      "--extension", join(cwd, "scripts/fixtures/wait-provider.mjs"), "--provider", "wait-proof", "--model", "wait-proof",
    ], { cwd, stdin: "pipe", stdout: "pipe", stderr: "inherit", env: {
      PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: join(home, "pi"), XDG_DATA_HOME: join(home, "data"),
      RECONCILE_WAIT_TEST_URL: new URL("v1", server.url).href,
    } });
    function stream(child: ReturnType<typeof launch>) {
      return ndJsonStream(new WritableStream({
        async write(data) { child.stdin.write(data); await child.stdin.flush(); },
      }), child.stdout);
    }
    async function stop(child: ReturnType<typeof launch>) {
      child.stdin.end();
      const kill = setTimeout(() => child.kill(), 5_000);
      await child.exited;
      clearTimeout(kill);
    }

    // T3's provider discovery runs outside the checkout. It may list models only.
    const probeProcess = launch();
    const probe = v1().onNotification("session/update", () => {}).connect(stream(probeProcess));
    try {
      await probe.agent.request("initialize", { protocolVersion: 1,
        clientInfo: { name: "t3-code-provider-test", version: "test" }, clientCapabilities: {} });
      const { sessionId, configOptions } = await probe.agent.request("session/new", { cwd: home, mcpServers: [] });
      expect(configOptions?.[0]).toMatchObject({ currentValue: "wait-proof/wait-proof" });
      await expect(probe.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "reject" }] })).rejects.toThrow();
      await probe.agent.request("session/close", { sessionId });
      expect(replies).toHaveLength(0);
    } finally {
      probe.close();
      await stop(probeProcess);
    }

    const child = launch();
    const updates: SessionUpdate[] = [];
    let idle = Promise.withResolvers<void>();
    const wake = Promise.withResolvers<void>();
    const peer = client()
      .onNotification("session/update", ({ params: { update } }) => {
        updates.push(update);
        if (SessionUpdate.isStateUpdate(update) && update.state === "idle" && update.stopReason) idle.resolve();
        if (SessionUpdate.isAgentMessage(update) &&
            update.content?.some(c => c.type === "text" && c.text === "RESULT_PICKED_UP")) wake.resolve();
      })
      .connect(stream(child));
    const rpc = peer.agent;
    async function exercise() {
      await rpc.request("initialize", { protocolVersion: 2, info: { name: "smoke", version: "test" }, capabilities: {} });
      await expect(rpc.request("session/new", { cwd: home })).rejects.toThrow();
      const { sessionId, availableCommands } = await rpc.request("session/new", { cwd });
      expect(availableCommands?.some(c => c.name === "wait")).toBe(true);
      async function ask(text: string) {
        idle = Promise.withResolvers<void>();
        await rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
        await idle.promise;
        expect(updates.at(-1)).toMatchObject({ state: "idle", stopReason: "end_turn" });
      }
      await ask("Hello");
      expect(updates).toContainEqual(expect.objectContaining({ sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "CHAT_OK" } }));
      await ask("/wait test -f ready && printf synthetic-result");
      await rpc.request("session/close", { sessionId });
      updates.length = 0;
      writeFileSync(join(cwd, "ready"), "finished while Pi was closed");
      await rpc.request("session/resume", { cwd, sessionId, replayFrom: { type: "start" } });
      expect(updates).toContainEqual(expect.objectContaining({ sessionUpdate: "agent_message",
        content: [{ type: "text", text: "CHAT_OK" }] }));
      await wake.promise;
      expect(replies).toEqual(["CHAT_OK", "RESULT_PICKED_UP"]);
      await rpc.request("session/close", { sessionId });
    }
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => timeout.reject(new Error("Workshop ACP timed out.")), 35_000);
    try {
      await Promise.race([exercise(), timeout.promise]);
    } finally {
      clearTimeout(timer);
      peer.close();
      await stop(child);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 45_000);
