// Host-owned policies. A child can request a profile, never supply its own permissions.
export type Profile = {
  description: string;
  model?: string;
  writes?: boolean;
  workspace?: string;
};

export type Task = {
  agent: string;
  task: string;
  context?: "fresh" | "fork";
  workspace?: string;
  model?: string;
  outputSchema?: object;
};

export type Update = { message: string; delivery: "queue" | "steer" };
export type Report = Update & { id: string; agent: string };
export type Options<H> = {
  history?: H;
  signal?: AbortSignal;
  onReport?: (report: Report) => void;
  onStart?: (id: string) => void;
};
export type Lease<W, A> = { workspace: W; finish(): Promise<A | undefined> };
export type Workspaces<W, A> = {
  modes: readonly string[];
  resolve(profile: Profile, requested?: string): string;
  open(mode: string, id: string, signal: AbortSignal): Promise<Lease<W, A>>;
};
export type Child<P, H, W> = {
  id: string;
  task: Task;
  profile: P;
  history?: H;
  report?: (update: Update) => void;
  workspace: W;
  signal: AbortSignal;
};
export type Result<O, A> = { id: string; agent: string; handoff?: A } & (
  | { status: "succeeded"; output: O }
  | { status: "failed" | "cancelled"; error: string }
);
export type Run<O, A> = {
  id: string;
  readonly status: "queued" | "running" | "finishing" | Result<O, A>["status"];
  done: Promise<Result<O, A>>;
  cancel(): void;
};
export type Dispatcher<H, O, A> = {
  catalog: { agent: string; description: string; workspace: string }[];
  modes: readonly string[];
  start(task: Task, options?: Options<H>): Run<O, A>;
  spawn(task: Task, options?: Options<H>): Promise<Result<O, A>>;
};

type Ports<P extends Profile, H, W, O, A> = {
  profiles: Record<string, P>;
  workspaces: Workspaces<W, A>;
  execute(child: Child<P, H, W>): Promise<O>;
  maxConcurrent?: number;
};

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

// No provider, filesystem or state-machine dependency. Each runtime owns one FIFO.
export function createSubagents<P extends Profile, H, W, O, A>(ports: Ports<P, H, W, O, A>) {
  const limit = ports.maxConcurrent ?? 4;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid concurrency limit.");
  const profiles = new Map(Object.entries(ports.profiles));
  const catalog = Array.from(profiles, ([agent, p]) => ({
    agent, description: p.description, workspace: ports.workspaces.resolve(p),
  }));
  const queue = new Set<() => void>();
  let active = 0;

  function drain() {
    while (active < limit && queue.size) {
      const next = queue.values().next().value!;
      queue.delete(next);
      active++;
      next();
    }
  }

  function start(request: Task, options: Options<H> = {}) {
    const id = crypto.randomUUID();
    const task = structuredClone(request);
    const profile = profiles.get(task.agent);
    // Snapshot at dispatch, before a queued child can observe later parent turns.
    const history = task.context === "fork" ? structuredClone(options.history) : undefined;
    const cancel = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, cancel.signal]) : cancel.signal;
    const identity = { id, agent: task.agent };
    let status: Run<O, A>["status"] = "queued";

    async function perform(): Promise<Result<O, A>> {
      let lease: Lease<W, A> | undefined;
      let result: Result<O, A>;
      try {
        signal.throwIfAborted();
        if (!profile) throw new Error(`Unknown agent: ${task.agent}`);
        if (!task.task.trim()) throw new Error("A child needs a task.");
        if (task.context === "fork" && history === undefined) throw new Error("Fork requires parent history.");
        const mode = ports.workspaces.resolve(profile, task.workspace);
        options.onStart?.(id);
        status = "running";
        lease = await ports.workspaces.open(mode, id, signal);
        signal.throwIfAborted();
        const report = options.onReport && ((update: Update) => {
          signal.throwIfAborted();
          if (status !== "running") throw new Error("Child is no longer running.");
          options.onReport!({ ...update, ...identity });
        });
        const output = await ports.execute({ id, task, profile, history, report, workspace: lease.workspace, signal });
        signal.throwIfAborted();
        result = { ...identity, status: "succeeded", output };
      } catch (error) {
        result = { ...identity, status: signal.aborted ? "cancelled" : "failed", error: message(error) };
      }

      // Cleanup and capture must outlive cancellation, including failed writers.
      if (lease) {
        status = "finishing";
        try {
          const handoff = await lease.finish();
          if (handoff !== undefined) result.handoff = handoff;
        } catch (error) {
          const prior = result.status === "succeeded" ? "" : result.error + ". ";
          result = { ...identity, status: "failed", error: prior + message(error) };
        }
      }
      return result;
    }

    const done = new Promise<Result<O, A>>(resolve => {
      function launch() {
        signal.removeEventListener("abort", dequeue);
        void perform().then(result => {
          status = result.status;
          active--;
          resolve(result);
          drain();
        });
      }
      function dequeue() {
        if (!queue.delete(launch)) return;
        status = "cancelled";
        resolve({ ...identity, status, error: message(signal.reason) });
      }
      queue.add(launch);
      if (signal.aborted) dequeue();
      else {
        signal.addEventListener("abort", dequeue, { once: true });
        drain();
      }
    });
    return { id, done, get status() { return status; }, cancel: () => cancel.abort() };
  }

  return { catalog, modes: ports.workspaces.modes, start, spawn: (task: Task, options?: Options<H>) => start(task, options).done };
}
