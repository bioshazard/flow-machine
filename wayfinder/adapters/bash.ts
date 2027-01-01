import { spawn } from "node:child_process";
import { once } from "node:events";
import { isAbsolute } from "node:path";
import { friendlyName } from "../../lib/names.ts";
import type { AuthorizeCommand } from "../../lib/agent-session.ts";

const bash = "/bin/bash";
const outputLimit = 16_000;

function launch(argv: readonly string[], cwd: string) {
  // Inherit the operator's tool paths, never the provider's credentials or Bash startup hooks.
  const { PATH, HOME, LANG, TMPDIR } = process.env;
  const child = spawn(argv[0], argv.slice(1), {
    cwd, env: { PATH, HOME, LANG, TMPDIR }, detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  function kill() {
    // The group includes package managers and the processes they start.
    if (!child.pid) return;
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited. */ }
  }
  let output = "";
  const collect = (text: string) => {
    if (output.length <= outputLimit) output += text.slice(0, outputLimit + 1 - output.length);
  };
  child.stdout.setEncoding("utf8").on("data", collect);
  child.stderr.setEncoding("utf8").on("data", collect);
  // A shell that exits after launching a child with & must not orphan it.
  child.once("exit", kill);
  const done = once(child, "close").then(([code]): number | null => code, () => null);
  return { kill, done, output: () => output.length > outputLimit ? output.slice(0, outputLimit) + "\n[truncated]" : output };
}

// Each session owns its own process groups. No handle grants access to a PID.
export function bashSession(authorize: AuthorizeCommand, timeoutMs = 60_000) {
  const lifetime = new AbortController();
  let serial = 0;
  const jobs = new Map<string, ReturnType<typeof launch>>();
  return {
    async run({ command, background }: { command: string; background?: boolean }, cwd: string, signal: AbortSignal) {
      const request = AbortSignal.any([signal, lifetime.signal]);
      request.throwIfAborted();
      if (!isAbsolute(cwd) || !command.trim() || cwd.includes("\0") || command.includes("\0")) throw new Error("Invalid Bash command or directory.");
      const script = "cd -- '" + cwd.replaceAll("'", "'\\''") + "' || exit 1\n" + command;
      const argv = Object.freeze([bash, "--noprofile", "--norc", "-c", script]);
      let allowed = false;
      try { allowed = await authorize(argv, request); } catch { /* Fail closed on transport errors. */ }
      request.throwIfAborted();
      if (allowed !== true) throw new Error("Bash permission denied. Do not retry.");

      const id = friendlyName(crypto.randomUUID()) + "-" + ++serial;
      let job: ReturnType<typeof launch>;
      try { job = launch(argv, cwd); } catch { throw new Error("Could not start Bash."); }
      jobs.set(id, job);
      void job.done.then(() => jobs.delete(id));
      const stop = background ? request : AbortSignal.any([request, AbortSignal.timeout(timeoutMs)]);
      stop.addEventListener("abort", job.kill, { once: true });
      let timer: NodeJS.Timeout | undefined;
      try {
        // Ownership moves from the turn to the session only after startup.
        const code = background ? await Promise.race([
          job.done, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 500); }),
        ]) : await job.done;
        request.throwIfAborted();
        if (stop.aborted) throw new Error("Bash timed out. Check the outcome before retrying.");
        if (code === undefined) return `Background job ${id} started. Verify readiness before sharing a link.\n` + job.output();
        const result = (code === null ? "Bash failed to start or was interrupted." : "Exit " + code + ".") + "\n" + job.output();
        if (code !== 0) throw new Error(result);
        return result;
      } finally {
        clearTimeout(timer);
        stop.removeEventListener("abort", job.kill);
      }
    },
    async stop(id: string, signal: AbortSignal) {
      signal.throwIfAborted();
      const job = jobs.get(id);
      if (!job) throw new Error("No running Bash job with that ID in this session.");
      job.kill();
      await job.done;
      return "Stopped background job " + id + ".";
    },
    async close() {
      lifetime.abort();
      await Promise.all([...jobs.values()].map(job => { job.kill(); return job.done; }));
    },
  };
}
