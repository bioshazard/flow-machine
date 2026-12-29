import { fromPromise } from "xstate";
import type { Dispatcher, Options, Result, Task } from "../runtime.ts";

// Failures are data, so a machine can still inspect a failed worker's patch.
export function subagentActor<H, O, A>(runtime: Pick<Dispatcher<H, O, A>, "spawn">) {
  return fromPromise<Result<O, A>, { task: Task } & Omit<Options<H>, "signal">>(({ input, signal }) =>
    runtime.spawn(input.task, { history: input.history, onReport: input.onReport, onStart: input.onStart, signal }),
  );
}
