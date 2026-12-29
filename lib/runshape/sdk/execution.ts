import type { ExecutionLifetime } from "../core/index.ts";

type Outcome<T> = { status: "completed"; value: T } | { status: "cancelled" | "failed" };
type Control = { started(): void; readonly pausing: boolean };

// One independent step per scope. The caller owns the work through preflight.
// Only the workflow knows when it has accepted the work and can release the
// caller. A pause is cooperative, at a checkpoint chosen by the workflow.
export function executionScope<T extends object>(observe: () => (outcome: Outcome<T>) => void) {
  let active: { stop: AbortController; pausing: boolean; done: Promise<void> } | undefined;
  let detached = false;
  return {
    get running() { return detached; },
    get pausing() { return active?.pausing === true; },
    pause() { if (detached && active) active.pausing = true; },
    async stop() {
      const step = active;
      step?.stop.abort();
      await step?.done;
    },
    async run(lifetime: ExecutionLifetime, caller: AbortSignal,
      work: (signal: AbortSignal, control?: Control) => Promise<T>): Promise<T | undefined> {
      if (active) throw new Error("Step already running.");
      caller.throwIfAborted();
      if (lifetime === "foreground") return work(caller);
      const stop = new AbortController();
      const cancel = () => stop.abort(caller.reason);
      caller.addEventListener("abort", cancel, { once: true });
      const release = () => caller.removeEventListener("abort", cancel);
      const reply = Promise.withResolvers<T | undefined>();
      const step = { stop, pausing: false, done: Promise.resolve() };
      active = step;
      step.done = (async () => {
        let finish: ReturnType<typeof observe> | undefined;
        let outcome: Outcome<T>;
        try {
          const value = await work(stop.signal, {
            get pausing() { return step.pausing; },
            started() {
              stop.signal.throwIfAborted();
              if (active !== step || detached) return;
              finish = observe();
              detached = true;
              release();
              reply.resolve(undefined);
            },
          });
          if (!detached) reply.resolve(value);
          outcome = { status: "completed", value };
        } catch (error) {
          if (!detached) reply.reject(error);
          outcome = { status: stop.signal.aborted ? "cancelled" : "failed" };
        } finally {
          release();
          active = undefined;
          detached = false;
        }
        finish?.(outcome);
      })();
      return reply.promise;
    },
  };
}
