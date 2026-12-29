import type { Job, Output } from "../domain/contracts.ts";
import { frontier, ResearchExhausted, type Planning, type Question, type ResearchDraft } from "../domain/planning.ts";
import { readSettled, settledDecisions } from "./evidence.ts";
import type { ObjectStore, ObserveWorker, Ports, ReadDecision, SettledDecision } from "./ports.ts";

type JobInput = Extract<Job, { slot: "research" }>;
type Result = Output<"research">;
type Run = (job: JobInput, signal: AbortSignal, readDecision?: ReadDecision) => Promise<Result>;
type Inputs = { job: JobInput; prior?: ResearchDraft; notes: SettledDecision[] };
type Task = {
  inputs: Inputs;
  run: Run;
  controller?: AbortController;
  result?: Omit<Result, "markdown"> & { researchRef?: string; interrupted?: boolean };
  failure?: { error: unknown };
};

export function focus(map: Planning, question: Question) {
  return { destination: map.destination, notes: map.notes, question,
    prerequisites: map.decisions.filter(d => question.blockedBy.includes(d.id)).map(({ researchRef, ...answer }) => answer) };
}

function eligible(map: Planning): Inputs[] {
  const notes = settledDecisions({ map }).filter(d => d.researchRef);
  return frontier(map).filter(q => q.kind === "research").map(q => {
    const prior = map.drafts?.find(d => d.id === q.id);
    const job: JobInput = { slot: "research", ...focus(map, q), ...(prior && { handoff: prior.text }) };
    // A replacement note can have the same summary and citations. Keep its
    // identity in the host's comparison, outside the worker's job.
    return { job, prior, notes: notes.filter(d => q.blockedBy.includes(d.id)) };
  });
}

// Each effort owns its pending work. Only the checkpoint owner can publish a
// result, against the latest accepted inputs rather than the launching turn.
export function researchPool(objects: ObjectStore, settled: () => void = () => {}, observe?: ObserveWorker,
  onResearchQueue?: (remaining: number, finished: number) => void) {
  const tasks = new Map<string, Task>();
  const running = new Set<Promise<void>>();
  let finished = 0;

  async function execute(task: Task, signal: AbortSignal) {
    const { job, prior, notes } = task.inputs;
    const report = observe?.({ slot: "research", title: job.question.title });
    try {
      const run = () => task.run(job, signal, readSettled(notes, objects));
      const { markdown, ...answer } = await (report?.within ? report.within(run) : run());
      signal.throwIfAborted();
      if (answer.kind === "blocked") task.result = answer;
      else {
        // Build the source list from host-verified citations, including Git revisions.
        const sources = answer.citations.map((source, i) => `[${i + 1}] ${source}`).join("\n\n");
        let researchRef;
        try {
          // Each segment has its own numbered citations. Only the host joins
          // verified sections. The next worker sees the short handoff alone.
          const previous = prior ? (await objects.get(prior.ref)) + "\n---\n\n" : "";
          researchRef = await objects.put(previous + markdown.trim() + "\n\n## Sources\n\n" + sources + "\n");
        } catch (cause) { throw new Error("Could not store research. Use /resume to retry.", { cause }); }
        signal.throwIfAborted();
        if (!researchRef?.trim()) throw new Error("Could not store research.");
        const citations = [...new Set([...(prior?.citations ?? []), ...answer.citations])];
        task.result = { ...answer, citations, researchRef };
      }
      report?.({ status: "completed", research: answer.kind });
    } catch (error) {
      if (!signal.aborted && error instanceof ResearchExhausted) {
        task.result = { kind: "blocked", interrupted: true, citations: [],
          text: prior ? "Research hit its limit. The last saved handoff is intact."
            : "Research hit its limit before a handoff was saved." };
      } else task.failure = { error };
      report?.({ status: signal.aborted ? "cancelled" : "failed" });
    }
  }

  function pump() {
    // Include queued jobs so a worker finishing and its successor starting
    // never look like two separate investigations.
    const queued = Array.from(tasks.values()).filter(task => !task.controller);
    const remaining = running.size + queued.length;
    onResearchQueue?.(remaining, finished);
    if (!remaining) finished = 0;
    for (const task of queued) {
      if (running.size >= 2) break;
      task.controller = new AbortController();
      const work = execute(task, task.controller.signal).finally(() => {
        running.delete(work);
        finished++;
        pump();
        settled();
      });
      running.add(work);
    }
  }

  function collect(map: Planning) {
    if (map.pending?.proposal.type === "chart" || map.reassess || !tasks.size) return map;
    const ready = eligible(map);
    for (const [id, task] of tasks) {
      const current = ready.find(input => input.job.question.id === id);
      if (!current || JSON.stringify(current) !== JSON.stringify(task.inputs)) {
        tasks.delete(id);
        task.controller?.abort();
        continue;
      }
      if (!task.result) continue;
      tasks.delete(id);
      const { kind, text, citations, researchRef } = task.result;
      const title = current.job.question.title;
      const drafts = map.drafts?.filter(d => d.id !== id) ?? [];
      if (kind === "found") {
        map = { ...map, ...(map.drafts && { drafts }),
          decisions: [...map.decisions, { id, title, kind: "answer", text, citations, researchRef }] };
      } else {
        if (kind === "handoff") map = { ...map, drafts: [...drafts, { id, text, citations, ref: researchRef! }] };
        const interrupted = kind === "handoff" || task.result.interrupted;
        map = { ...map, waiting: [...(map.waiting ?? []), { id, reason: text, ...(interrupted && { interrupted: true }) }] };
      }
    }
    return map;
  }

  function forTurn(run: Run): Ports["research"] {
    return {
      collect,
      start(map) {
        for (const inputs of eligible(map)) {
          const id = inputs.job.question.id;
          if (!tasks.has(id)) tasks.set(id, { inputs: structuredClone(inputs), run });
        }
        pump();
      },
      async wait() {
        if (running.size) return Promise.race(running);
        for (const [id, task] of tasks) {
          if (!task.failure) continue;
          tasks.delete(id);
          throw task.failure.error;
        }
      },
    };
  }

  return {
    collect, forTurn,
    get busy() { return running.size > 0; },
    async cancel() {
      for (const task of tasks.values()) task.controller?.abort();
      tasks.clear();
      await Promise.all(running);
    },
  };
}
