import { spawn } from "node:child_process";

// Pi owns stdout. A launcher may own a second process, so give EOF a chance
// to flush both session logs before signalling our private process group.
export function start<Event>(command: string[], cwd: string, env: NodeJS.ProcessEnv | undefined,
  event: (packet: Event) => void, stopped: (error: Error) => void) {
  const group = process.platform !== "win32";
  const child = spawn(command[0], command.slice(1), {
    cwd, env: { ...process.env, ...env }, detached: group, stdio: ["pipe", "pipe", "inherit"],
  });
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<unknown>>>();
  const done = Promise.withResolvers<void>();
  let failure: Error | undefined;

  function signal(name: NodeJS.Signals) {
    if (!child.pid) return;
    try {
      if (group) process.kill(-child.pid, name);
      else child.kill(name);
    } catch { /* Already exited. */ }
  }
  const termination: NodeJS.Timeout[] = [];
  function close(reason = new Error("Pi RPC session closed.")) {
    if (!failure) {
      failure = reason;
      for (const waiter of pending.values()) waiter.reject(reason);
      pending.clear();
      stopped(reason);
      child.stdin.end();
      termination.push(setTimeout(() => signal("SIGTERM"), 1500), setTimeout(() => signal("SIGKILL"), 3000));
    }
    return done.promise;
  }
  child.once("error", close);
  child.stdin.on("error", close);
  child.stdout.on("error", close);
  child.once("close", (code, signal) => {
    close(new Error(`Pi RPC exited (${signal ?? code}). Check launcher diagnostics on stderr.`));
    termination.forEach(clearTimeout);
    done.resolve();
  });

  let buffer = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (failure) return;
    buffer += chunk;
    try {
      // JSON strings can contain Unicode line separators. Only LF ends a record.
      let end: number;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        const packet = JSON.parse(line);
        if (packet.type !== "response") event(packet);
        else {
          const waiter = pending.get(packet.id);
          if (packet.success) waiter?.resolve(packet.data);
          else waiter?.reject(new Error(packet.error || "Pi command failed."));
        }
      }
    } catch { void close(new Error("Invalid Pi RPC output. Use a launcher with JSONL-only stdout.")); }
  });

  function write(packet: object) {
    if (!failure) child.stdin.write(JSON.stringify(packet) + "\n");
  }
  async function request<T = void>(type: string, args: object = {}, timeout = 30_000, signal?: AbortSignal) {
    if (failure) throw failure;
    const id = crypto.randomUUID(), waiter = Promise.withResolvers<unknown>();
    signal?.throwIfAborted();
    const cancel = () => waiter.reject(new Error("Pi request aborted."));
    signal?.addEventListener("abort", cancel, { once: true });
    pending.set(id, waiter);
    const timer = setTimeout(() => close(new Error(`Pi RPC ${type} timed out.`)), timeout);
    try {
      write({ type, id, ...args });
      return await waiter.promise as T;
    } finally {
      signal?.removeEventListener("abort", cancel);
      pending.delete(id);
      clearTimeout(timer);
    }
  }
  return { request, write, close };
}
