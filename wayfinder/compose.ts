import type { HostTools } from "../lib/host-tools.ts";
import { catalog, type Source } from "../lib/context/index.ts";
import { readers } from "./adapters/pi/context.ts";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createActor, toPromise } from "xstate";
import { MissingSession, type AuthorizeCommand } from "../lib/agent-session.ts";
import { createWorkflowPi, workflowProfile, workflowTarget } from "../lib/index.ts";
import { digest, executionLifetime, type ModelSize, type ModelSizes } from "../lib/runshape/core/index.ts";
import { abortable, type Trace, type ToolDisplay } from "../lib/runshape/sdk/index.ts";
import { inspectSession } from "../lib/runshape/xstate/index.ts";
import { gitIntegration, outside, projectRoot } from "./adapters/git.ts";
import { approvedSources, piExecutor, snapshotArtifacts, toolDefinitions } from "./adapters/pi.ts";
import { artifactCatalog, projectArtifacts } from "./adapters/artifacts.ts";
import { projectCommand } from "./adapters/project.ts";
import { documents } from "./adapters/documents.ts";
import { bashSession } from "./adapters/bash.ts";
import { localObjects } from "./adapters/objects.ts";
import { loadPersonalSkills } from "./adapters/personal.ts";
import { preview as manualPreview } from "./adapters/manual-preview.ts";
import { checkpoint, lookupExecutable, readIdleSource } from "./adapters/sqlite.ts";
import { forkPlan } from "./application/fork-plan.ts";
import { forkInterview, forkMap } from "./application/fork-map.ts";
import { verifyRecovery } from "./application/implementation.ts";
import { locate, prototypeReader, prototypes } from "./adapters/prototypes.ts";
import { researchPool } from "./application/research.ts";
import { saveCheckpoint } from "./application/tickets.ts";
import { settledDecisions } from "./application/evidence.ts";
import { preview } from "./application/mapping.ts";
import { projectCommands } from "./domain/delivery.ts";
import { buildDialogue } from "./application/dialogue.ts";
import { workflow } from "./application/machine.ts";
import type { ArtifactGrant, Effort, Executor, Invocation, Job, ObjectStore, ObserveStep, ObserveWorker, TicketStore } from "./application/ports.ts";
import { install, release, type Tuning } from "./release.ts";

export const workflowModel = "workflow";

// Provider-specific choices belong to this installation, outside the release.
export function wayfinderModels(provider = "codex", overrides: Partial<Record<ModelSize, string>> = {}) {
  if (provider !== "codex") return workflowProfile(provider, overrides);
  return workflowProfile(provider, {
    large: overrides.large ?? "gpt-6.3-astra", medium: overrides.medium ?? "gpt-6.2-sol", small: overrides.small,
  });
}

type Options = {
  authorizeCommand?: AuthorizeCommand;
  artifacts?: readonly ArtifactGrant[];
  sources?: readonly string[]; context?: readonly Source[]; hostTools?: HostTools;
  repo: string; dir?: string; id: string; model?: string; modelSizes?: ModelSizes; resume?: boolean;
  check: string[]; prepare?: string[]; quickCheck?: string[];
  executor?: Executor; version?: string; progress?(text: string): void;
  onWorker?: ObserveWorker;
  onResearchQueue?(remaining: number, finished: number): void;
  onStep?: ObserveStep;
  onTrace?(event: Trace, display?: ToolDisplay | string): void;
  objects?: ObjectStore; tickets?: TicketStore; documents?: typeof documents;
  integration?: typeof gitIntegration; tuning?: Tuning;
};

export function projectState(cwd: string, base?: string) {
  const repo = projectRoot(cwd);
  const dir = resolve(base ?? process.env.XDG_STATE_HOME ?? resolve(homedir(), ".local/state"),
    "flow-machine", "wayfinder", digest(repo).slice(7));
  outside(repo, dir);
  return { repo, dir };
}

export function personalSkills() {
  const config = process.env.XDG_CONFIG_HOME || resolve(homedir(), ".config");
  return loadPersonalSkills({
    config: resolve(config, "flow-machine/wayfinder/skills.json"),
    skills: resolve(homedir(), ".agents/skills"),
    storage: cwd => resolve(projectState(cwd).dir, "personal"),
    target: model => model === workflowModel ? wayfinderModels(process.env.FLOW_MODEL_PROFILE?.trim(), {
      medium: process.env.FLOW_MODEL_MEDIUM?.trim() || undefined,
    }).medium : workflowTarget(model),
    connect: createWorkflowPi, preview: manualPreview,
  });
}

export function pinnedExecutable(cwd: string, id: string, dir?: string) {
  return lookupExecutable(projectState(cwd, dir).dir, id);
}

export function open(options: Options): Effort & { composition: string } {
  const { repo, dir } = projectState(options.repo, options.dir);
  const check = options.check.slice();
  const quickCheck = options.quickCheck?.slice() ?? projectCommand(repo, "quickCheck");
  if (quickCheck && !quickCheck[0]?.trim()) throw new Error("Expected a quick check command.");
  const prepare = options.prepare?.slice() ?? projectCommand(repo, "prepare");
  if (prepare && !prepare[0]?.trim()) throw new Error("Expected a worktree preparation command.");
  const commands = { check, ...(prepare && { prepare }), ...(quickCheck && { quickCheck }) };
  const sources = approvedSources(options.sources ?? []);
  const { onStep, onTrace } = options;
  function observe(save: (event: Trace) => void) {
    if (!onTrace) return save;
    return (event: Trace, display?: ToolDisplay | string) => {
      save(event);
      onTrace(event, display);
    };
  }
  const progress = options.progress ?? (() => {});
  const onWorker: ObserveWorker = options.onWorker ?? (worker => {
    if (worker.slot === "scout") progress(worker.source ? "Checking an external source" : "Checking project files");
    else if (worker.slot === "research") progress("Researching " + worker.title);
    else if (worker.slot === "implement") {
      if (worker.recovery === "check") progress("Debugging the failed project check");
      else if (worker.recovery === "merge") progress("Reconciling changes for " + worker.title);
      else progress(worker.correction ? "Addressing review findings" : "Implementing " + worker.title);
    } else if (worker.focused) progress(worker.slot === "specReview" ? "Verifying spec findings" : "Verifying standards findings");
    else progress(worker.slot === "specReview" ? "Reviewing the approved spec" : "Reviewing repository standards");
    return () => {};
  });
  if (!check[0] || !options.id.trim()) throw new Error("Expected an effort ID and project check.");
  const context = readers(sources, options.context ?? []);
  const artifacts = snapshotArtifacts(options.artifacts ?? projectArtifacts(dir));
  const artifactInfo = artifactCatalog(artifacts);
  const shell = options.authorizeCommand && bashSession(options.authorizeCommand);
  const host = release(options.version ?? "local", slot =>
    toolDefinitions(slot, context, options.hostTools, check, quickCheck, artifacts, shell), options.tuning);
  const store = checkpoint(dir, options.id, host, options.model ?? workflowModel,
    options.modelSizes ?? wayfinderModels(), projectCommands(commands), options.resume);
  if (!store) throw new MissingSession();
  try {
    const { pin, composition, researchEmit, discussionEmit } = store;
    const execution = Object.freeze({
      build: executionLifetime(composition.graph, "build"),
      research: executionLifetime(composition.graph, "research"),
    });
    const tickets = options.tickets ?? store.tickets;
    const objectDir = resolve(dir, "objects");
    if (!options.objects) outside(repo, objectDir);
    const objects = options.objects ?? localObjects(objectDir);
    const demos = { repo, dir: resolve(dir, pin.process) };
    const branch = "wayfinder/" + pin.process;
    const integration = (branch: string) => (options.integration ?? gitIntegration)({
      repo, branch, artifacts: resolve(dir, "worktrees"), ...commands, onStep,
      reviewArtifacts() {
        const { approved, revision, tickets } = store.read();
        if (!approved?.build || approved.revision !== revision) return [];
        return artifactInfo.filter(a => tickets?.some(t => t.id === a.ticket));
      },
    });
    const git = integration(branch);
    const executor: Executor & { close?(): void } = options.executor ??
      piExecutor(repo, undefined, commands, sources, prototypeReader(repo, demos.dir),
        async () => await git.baseline() === "ready", options.context, options.hostTools, artifacts, shell,
        () => {
          const demo = store.read().prototype;
          if (demo?.artifact && demo.kind === "ui") return locate(demos.dir, demo.artifact, demo.kind);
        });
    const runtime = install(host, composition, executor, onWorker);
    const dispose = () => {
      store.close();
      if (!options.executor) executor.close?.();
    };
    const lifetime = new AbortController();
    let active: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let discussion: ReturnType<typeof buildDialogue> | undefined;
    let closing: Promise<void> | undefined;
    let unlock: (() => Promise<void>) | undefined;
    let releasing = Promise.resolve();
    let backgroundFailure: { error: unknown } | undefined;
    // Keep the effort lease across turns only while this process has work in
    // flight. Never hold a SQLite transaction across a model call.
    function releaseIfIdle() {
      if (!active && !pool.busy && unlock) {
        releasing = unlock();
        unlock = undefined;
      }
      return releasing;
    }
    const publish = () => {
      const state = store.read();
      if (state.phase !== "mapping" || !state.map) return state;
      const map = pool.collect(state.map);
      if (map === state.map) return state;
      const next = { ...state, map };
      saveCheckpoint({ tickets, onStep, save: store.save }, next, state);
      return next;
    };
    function publishBackground() {
      try { publish(); }
      catch (error) { backgroundFailure = { error }; }
    }
    const pool = researchPool(objects, () => {
      if (active || lifetime.signal.aborted) return;
      publishBackground();
      void releaseIfIdle().catch(error => { backgroundFailure = { error }; });
    }, onWorker, options.onResearchQueue);
    const abortResearch = () => { void pool.cancel(); };
    const revision = (value: unknown) => digest([pin.snapshot, value]);
    const copy = async (id: string, kind: "map" | "plan" | "upgrade") => {
      if (closing || active || pool.busy) throw new Error("The effort is busy.");
      active = Promise.withResolvers<void>();
      try {
        const release = await store.acquire();
        try {
          if (store.read().phase !== "new" || tickets.list().length) throw new Error("Copy into a new effort only.");
          const { state: source, process } = readIdleSource(dir, id);
          const interview = kind === "upgrade" ? forkInterview(source) : undefined;
          const map = kind === "map" || (kind === "upgrade" && (source.phase === "mapping" || source.phase === "mapped"));
          const state = interview ?? (map ? forkMap(source) : forkPlan(source, await git.base(), { revision, ...commands }));
          if (state.phase === "approval" && await git.head()) throw new Error("The destination branch already exists.");
          if (state.phase === "approval" && state.map) {
            const original = integration("wayfinder/" + process);
            if (await original.head() !== source.head) throw new Error("The original delivery branch changed.");
            if (source.head && !state.recoveredHead) await original.verifyChild(state.base!, source.head);
          }
          for (const decision of state.map?.decisions ?? []) {
            if (!decision.researchRef) continue;
            try { await objects.get(decision.researchRef); }
            catch { throw new Error("Restore the original research note for “" + decision.title + "” before copying."); }
          }
          if (state.recoveredHead) await verifyRecovery(git, state);
          lifetime.signal.throwIfAborted();
          saveCheckpoint({ tickets, save: store.save }, state, undefined, null);
          return state;
        } finally { await release(); }
      } finally { active.resolve(); active = undefined; }
    };
    return {
      execution, aliases: store.aliases, access: catalog(context), artifacts: artifactInfo, hostTools: !!options.hostTools, shell: !!shell, branch, tickets,
      budget: Object.freeze({ ...runtime.budget,
        implement: Object.freeze({ ...composition.bindings.implement.limits }),
        smallBuild: Object.freeze({ ...composition.bindings.smallBuild.limits }) }),
      quickCheck: quickCheck && Object.freeze([...quickCheck]),
      prepare: prepare && Object.freeze([...prepare]), check: Object.freeze([...check]), composition: pin.composition, state: store.read,
      forkMap: id => copy(id, "map"),
      forkPlan: id => copy(id, "plan"),
      upgrade: id => copy(id, "upgrade"),
      researchIndex() {
        const state = store.read();
        const notes = settledDecisions(state).flatMap(d => d.researchRef
          ? [{ id: d.id, title: d.title, path: objects.localPath?.(d.researchRef) }] : []);
        const drafts = state.map?.drafts?.map(d => ({
          id: d.id, title: state.map!.questions.find(q => q.id === d.id)?.title ?? d.id,
          path: objects.localPath?.(d.ref), draft: true,
        })) ?? [];
        return [...notes, ...drafts];
      },
      async readResearch(ticketId) {
        const state = store.read();
        const draft = state.map?.drafts?.find(d => d.id === ticketId);
        if (draft) return "## Research in progress\n\n" + draft.text + "\n\n" + await objects.get(draft.ref);
        const decision = settledDecisions(state).find(d => d.id === ticketId);
        if (decision?.researchRef) return objects.get(decision.researchRef);
      },
      async draftPath(id) {
        const { phase, map } = store.read();
        if (phase !== "mapping" || !map?.pending || map.pending.id !== id || !objects.localPath) return;
        const ref = await objects.put(preview(map, map.pending.proposal));
        if (store.read().map?.pending?.id === id) return objects.localPath(ref);
      },
      prototypePath: (artifact, kind) => locate(demos.dir, artifact, kind),
      get discussBuild() { return discussion?.ask; },
      get model() { return store.model; },
      setModel(value) {
        if (active) throw new Error("Cannot change models during a turn.");
        store.setModel(value);
      },
      async turn(command, caller = new AbortController().signal, build) {
        if (closing || active) throw new Error("Effort is closed or busy.");
        active = Promise.withResolvers<void>();
        caller = AbortSignal.any([caller, lifetime.signal]);
        try {
          if (!unlock) {
            await releasing;
            unlock = await store.acquire();
            store.recoverSideRuns();
          }
          if (backgroundFailure) {
            const { error } = backgroundFailure;
            backgroundFailure = undefined;
            throw error;
          }
          caller.throwIfAborted();
          const state = publish();
          const model = store.model;
          const override = model === workflowModel ? undefined : workflowTarget(model);
          const modelSizes = override ? { large: override, medium: override, small: override } : store.modelSizes;
          const session = runtime.session({
            modelSizes,
            pin, composition, emit: observe(store.emit), previous: store.previous(), input: command, state, environment: { model, ...commands, sources },
          });
          try {
            const signal = AbortSignal.any([caller, session.signal]);
            const invoke = runtime.invoker(session, signal);
            // Side runs use the pinned models but have their own meter and
            // trace. Neither can checkpoint or replace the main run.
            async function sideRun<J extends Extract<Job, { slot: "research" | "discuss" }>>(
              job: J, cancel: AbortSignal, options?: Invocation,
            ) {
              const research = job.slot === "research";
              const side = runtime.session({
                pin, composition, modelSizes, input: job,
                ...(research && { state: job.question, environment: { model, ...commands, sources } }),
                emit: observe(research ? researchEmit(job.question.id, session.run) : discussionEmit(session.run)),
              });
              const child = AbortSignal.any([cancel, side.signal]);
              const result = await runtime.invoker(side, child)(job, options).catch(error => {
                side.close(child.aborted ? "cancelled" : "failed");
                throw error;
              });
              side.close("completed", digest(result));
              return result;
            }
            const research = pool.forTurn((job, cancel, readDecision) => sideRun(job, cancel, { readDecision }));
            const delivery = build && {
              get pausing() { return build.pausing; },
              started() {
                build.started();
                discussion ??= buildDialogue(store.read, build, runtime.budget.implementationWorkers,
                  (job, request) => sideRun(job, AbortSignal.any([request, signal])));
              },
            };
            const { machine, finish } = workflow({
              research: { ...research, wait: () => abortable(research.wait(), signal) },
              project: { root: repo, effort: pin.process }, git, ...commands, tickets, objects, documents: options.documents ?? documents,
              save: store.save, planningHistory: store.planningHistory,
              signal, onWorker, onStep, progress, revision, implementationWorkers: runtime.budget.implementationWorkers,
              build: delivery, invoke, prototype: prototypes({ ...demos, invoke, signal }),
            }, state, command);
            const actor = createActor(machine, { inspect: inspectSession(session) });
            const output = toPromise(actor);
            actor.start();
            const next = await output.finally(finish);
            if (execution.research === "foreground") {
              while (pool.busy) await abortable(research.wait(), signal);
            }
            const result = next.phase === "mapping" ? publish() : next;
            session.close(result.phase === "delivered" ? "completed" : "continued", digest(result));
            return result;
          } catch (error) {
            if (execution.research === "foreground") await pool.cancel();
            publishBackground();
            session.close(caller.aborted ? "cancelled" : "failed");
            throw error;
          }
        } finally {
          const last = discussion;
          discussion = undefined;
          await last?.close();
          active.resolve();
          active = undefined;
          await releaseIfIdle();
        }
      },
      abortResearch,
      close() {
        return closing ??= (async () => {
          lifetime.abort();
          try {
            await Promise.all([active?.promise, pool.cancel(), shell?.close()]);
            await releaseIfIdle();
          } finally { dispose(); }
        })();
      },
    };
  } catch (error) { store.close(); throw error; }
}
