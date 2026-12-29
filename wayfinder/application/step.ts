import type { Ports, Step } from "./ports.ts";

// Report the operation itself. A later decision or retry starts its own activity.
export async function runStep<T>(ports: Pick<Ports, "signal" | "onStep"> & { progress?: Ports["progress"] }, step: Step, run: () => Promise<T>, fallback?: string) {
  const finish = ports.onStep?.(step);
  if (!ports.onStep && fallback) ports.progress?.(fallback);
  let completed = false;
  try {
    const result = await run();
    completed = true;
    return result;
  } finally {
    finish?.(ports.signal.aborted ? "cancelled" : completed ? "completed" : "failed");
  }
}
