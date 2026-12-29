import type { Output } from "../domain/contracts.ts";
import type { Outcome, Ports, Worker } from "./ports.ts";

// A question ends the attempt before Git can commit a partial edit.
export class WorkerQuestion extends Error {}

type WorkerResult = string | Output<"scout"> | { unchanged: string } |
  { findings: readonly unknown[]; observations?: readonly unknown[]; question?: string };

function completed(result: WorkerResult): Outcome {
  if (typeof result === "string") return { status: "completed", candidate: result };
  if ("kind" in result) return { status: "completed", scout: result.kind };
  if ("unchanged" in result) return { status: "completed", unchanged: result.unchanged };
  if (result.question?.trim()) return { status: "completed", question: result.question.trim() };
  return { status: "completed", findings: result.findings.length,
    ...(result.observations?.length && { observations: result.observations.length }) };
}

// One observation per attempt. The adapter owns correlation IDs.
export async function runWorker<T extends WorkerResult>(
  ports: Pick<Ports, "onWorker" | "signal">, worker: Worker, run: () => Promise<T>,
): Promise<T> {
  const finish = ports.onWorker(worker);
  let outcome: Outcome = { status: "failed" };
  try {
    const result = await (finish.within ? finish.within(run) : run());
    outcome = completed(result);
    return result;
  } catch (error) {
    if (error instanceof WorkerQuestion) outcome = { status: "completed", question: error.message };
    throw error;
  } finally {
    finish(ports.signal.aborted ? { status: "cancelled" } : outcome);
  }
}
