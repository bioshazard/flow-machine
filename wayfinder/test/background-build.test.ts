import { expect, test } from "bun:test";
import { backend } from "../adapters/acp.ts";
import { open } from "../compose.ts";
import { project, spec, tickets } from "./subscriptions.ts";

async function session(p: ReturnType<typeof project>, options: { resume?: boolean; background?: boolean }) {
  const started = Promise.withResolvers<void>();
  const workers: string[] = [], builds: string[] = [], cancelled: string[] = [];
  const running = new Set<string>();
  const signal = new AbortController().signal;
  const app = await backend([{ id: "fixture", name: "Test", images: false }], settings => open({
    ...settings, dir: p.dir, check: ["true"],
    async executor(job, _instructions, _model, _cwd, signal) {
      switch (job.slot) {
        case "interview": return { kind: "spec", text: spec.title };
        case "spec": return spec;
        case "slice": return { tickets: tickets.map(ticket => ({ ...ticket, dependsOn: [] })) };
        case "discuss": throw new Error("Provider unavailable");
        case "implement":
          running.add(job.ticket.id);
          if (running.size === 2) started.resolve();
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
          running.delete(job.ticket.id);
          throw signal.reason;
        default: throw new Error("Unexpected job " + job.slot);
      }
    },
  })).open({
    cwd: p.repo, id: "cancel-subscription", resume: false, ...options, signal,
    emit(event) {
      if (event.type !== "child") return;
      if (event.status === "running") (event.background ? builds : workers).push(event.id);
      if (event.status === "cancelled") cancelled.push(event.id);
    },
  });
  async function send(input: string, beforeBuild?: () => void) {
    let text = "";
    await app.prompt({ input, images: [], signal, write(chunk) { text += chunk; },
      async choose(_, options) {
        if (options.some(o => o.value === "confirm")) return "confirm";
        beforeBuild?.();
        return "build";
      },
    });
    return text;
  }
  return { app, send, started: started.promise, workers, builds, cancelled, running };
}

test("closing drains the detached build and reopening waits for an explicit resume with fresh child IDs", async () => {
  using p = project();
  const first = await session(p, { background: true });
  try {
    await first.send(spec.title);
    await first.started;
    expect(first.builds).toHaveLength(1);
    expect(first.workers).toHaveLength(2);
  } finally { await first.app.close(); }
  expect(first.running.size).toBe(0);
  expect(first.cancelled.sort()).toEqual([...first.workers, ...first.builds].sort());
  expect(p.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);

  const next = await session(p, { resume: true, background: true });
  try {
    const status = await next.send("/status");
    expect(status).toContain("/resume");
    expect(status).not.toContain("Build running");
    expect([...next.builds, ...next.workers]).toEqual([]);
    await next.send("/resume");
    await next.started;
    expect(next.builds).toHaveLength(1);
    expect(next.workers).toHaveLength(2);
    expect(new Set([...first.builds, ...first.workers, ...next.builds, ...next.workers]).size).toBe(6);
    expect(await next.send("What would happen if I stop the build?")).toContain("I couldn’t answer that. Build running");
    expect(await next.send("Pause the build.")).toContain("Pausing");
    expect(next.running.size).toBe(2);
    expect(await next.send("stop the build")).toContain("Build stopped");
    expect(next.running.size).toBe(0);
    expect(next.cancelled.sort()).toEqual([...next.workers, ...next.builds].sort());
  } finally { await next.app.close(); }
}, 20_000);

test("approval fails in the foreground if the project moved while the operator reviewed the plan", async () => {
  using p = project();
  const run = await session(p, { background: true });
  try {
    await expect(run.send(spec.title, () => p.git("commit", "--allow-empty", "-qm", "Moved base")))
      .rejects.toThrow(/project changed/i);
    expect([...run.builds, ...run.workers]).toEqual([]);
    expect(await run.send("/status")).toContain("/build");
  } finally { await run.app.close(); }
}, 20_000);

test("clients without background support keep implementation attached to the prompt", async () => {
  using p = project();
  const run = await session(p, {});
  try {
    const reply = run.send(spec.title);
    expect(await Promise.race([run.started, reply])).toBeUndefined();
    expect(run.builds).toEqual([]);
    expect(run.workers).toHaveLength(2);
    await run.app.abort();
    await expect(reply).rejects.toThrow();
    expect(run.cancelled.sort()).toEqual(run.workers.sort());
    expect(run.running.size).toBe(0);
  } finally { await run.app.close(); }
}, 20_000);
