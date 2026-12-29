import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { createActor, toPromise } from "xstate";
import type { Pi } from "../../lib/index.ts";
import { digest, type Composition } from "../../lib/runshape/core/index.ts";
import { bindGraph, recoverInterrupted, type Session, type Trace } from "../../lib/runshape/sdk/index.ts";
import { sqliteRegistry } from "../../lib/runshape/sqlite/index.ts";
import { inspectSession } from "../../lib/runshape/xstate/index.ts";
import { artifactRoot, gitEnvironment } from "../../lib/subagents/adapters/git.ts";
import { ReviewFailure } from "../reviewer/index.ts";
import { agents, type Artifact } from "./agents.ts";
import { assertCompatible, factoryDefinition, factoryGraph } from "./definition.ts";
import { deliveries } from "./sqlite.ts";
import { supervisor, type Batch, type Limits } from "./supervisor.ts";

type Options = {
  repo: string; path?: string; project?: string; artifacts?: string;
  connect?: (model?: string) => Promise<Pi>;
  limits?: Limits; request?: string; resume?: string; label?: string;
  composition?: Composition; assignment?: string;
  onStart?(batch: string): void;
};

export async function runFactory(options: Options) {
  const { repo, path, project, resume, label, request, assignment, connect } = options;
  if ((resume !== undefined && (!resume || label || request || options.composition || assignment || options.limits)) ||
      (label !== undefined && (!label || options.composition || assignment))) throw new Error("Ambiguous factory target.");
  if (request !== undefined && !request.trim()) throw new Error("Expected a nonempty request key.");
  const store = deliveries<Artifact>(repo, path, project);
  const { db, root } = store;
  try {
    const registry = sqliteRegistry(db);
    // A retry of the same request reopens the same batch. Never resolve a
    // moving label twice, or create a pin without its application checkpoint.
    const base = resume ? "" : execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: root, env: gitEnvironment(), encoding: "utf8",
    }).trim();
    const { batch, pin, composition, selection } = db.transaction(() => {
      const key = digest([root, store.project, request ?? crypto.randomUUID()]);
      const pin = resume ? registry.resume(resume) : registry.start(key, label ? { label } : {
        composition: registry.publish(options.composition === undefined ? factoryDefinition() : options.composition, "local factory"),
        ...(assignment !== undefined && { assignment }),
      });
      const composition = registry.load(pin.composition);
      assertCompatible(composition);
      const existing = resume || (request && store.batch.has(pin.process));
      const batch = existing ? store.batch.open(pin.process) : store.batch.open(options.limits ?? { maxItems: 3 }, {
        process: pin.process, base, artifacts: resolve(options.artifacts ?? artifactRoot()),
      });
      if (batch.selection?.process !== pin.process) throw new Error("Batch has no matching release pin.");
      return { batch, pin, composition, selection: batch.selection };
    }).immediate();
    options.onStart?.(batch.id);
    const { artifacts, base: commit } = selection;
    const emit = (event: Trace) => store.record(batch.id, event);
    const history = store.trace(batch.id);
    const runs = history.filter(e => e.type === "run.start").map(e => e.run);
    const interrupted = recoverInterrupted(history, Date.now());
    if (interrupted) emit(interrupted);
    const current = batch.assess();
    if (current.stop) return { project: store.project, pin, runs, report: { ...current, stop: current.stop } };

    const { execution, bindings } = agents(root, () => session, { connect, artifacts, base: commit, usage: batch.usage });
    const openSession = bindGraph(factoryGraph(), bindings);

    // Each root covers one delivery. The previous job is already committed
    // before the supervisor can admit the next one.
    function begin(state: typeof current) {
      const session = openSession({
        pin, composition, emit, previous: runs.at(-1), environment: { base: commit, bun: Bun.version },
        input: { batch: batch.id, limits: state.limits },
        state: { gradient: state.gradient, tokens: state.tokens, checkpoint: state.jobs.at(-1) ?? null },
      });
      runs.push(session.run);
      return session;
    }
    let session: Session = begin(current);
    let claimed = false;
    const port: Batch<Artifact> = {
      ...batch,
      finish(reason, gradient) {
        session.beforeTransition();
        batch.finish(reason, gradient);
      },
      delivery: {
        ...batch.delivery,
        save(job) {
          batch.delivery.save(job);
          if (job.work?.failure && job.work.artifact) {
            emit({ run: session.run, at: Date.now(), type: "partial", digest: digest(job.work.artifact.sha256) });
          }
        },
        // Inspection runs after entry actions. Check before publishing a verdict.
        finish(job, outcome) {
          session.beforeTransition();
          return batch.delivery.finish(job, outcome);
        },
        claim(id?: string) {
          if (claimed) {
            const state = batch.assess();
            session.close("continued", digest(state.jobs.at(-1)));
            session = begin(state);
          }
          claimed = true;
          return batch.delivery.claim(id);
        },
      },
    };
    const machine = supervisor(port, execution);
    const actor = createActor(machine, { inspect: inspectSession(() => session) });
    const done = toPromise(actor);
    try {
      actor.start();
      const report = await done;
      const failure = report.jobs.at(-1)?.work?.failure;
      session.close(failure ?? "completed", digest([batch.id, report.stop, report.jobs.map(j => j.id)]));
      return { project: store.project, pin, runs, report };
    } catch (error) {
      session.close(error instanceof ReviewFailure ? error.status : "failed");
      throw error;
    }
  } finally {
    store.close();
  }
}
