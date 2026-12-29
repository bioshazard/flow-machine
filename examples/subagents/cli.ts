#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { createActor, toPromise } from "xstate";
import { createCodex } from "../../lib/index.ts";
import { recoverGit } from "../../lib/subagents/adapters/git.ts";
import { delegate } from "./delegate.ts";
import { openJournal } from "./journal.ts";
import { audit } from "./machine.ts";
import { team } from "./profiles.ts";

const usage = `bun examples/subagents/cli.ts <command> "<task>"
  scout | reviewer   Read the current checkout
  worker             Edit a detached worktree and capture a patch
  audit              XState runs scout and reviewer concurrently
  delegate           Pi delegates tasks, optionally in the background
  --progress         Stream delegation events to stderr
  --save             Save this delegation and its parent transcript locally
  runs | show <id>   List saved runs or inspect their events
  recover <id>       Salvage an interrupted saved run before resuming
  resume <id> "task" Continue a saved parent conversation as a new saved run`;

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" }, save: { type: "boolean" }, progress: { type: "boolean" },
    }, allowPositionals: true,
  });
  if (values.help) return console.log(usage);
  const [agent, ...words] = positionals;
  const repo = process.cwd();
  if (agent === "runs" || agent === "show" || agent === "recover") {
    if (agent !== "runs" && !words[0]) throw new Error(usage);
    const journal = openJournal(repo);
    try {
      if (agent === "recover") await journal.recover(words[0], id => recoverGit({ repo }, id));
      console.log(JSON.stringify(agent === "runs" ? journal.list() : journal.show(words[0]), null, 2));
    } finally { journal.close(); }
    return;
  }
  const previous = agent === "resume" ? words.shift() : undefined;
  const task = words.join(" ").trim();
  if (!task) throw new Error(usage);
  if ((values.save || values.progress) && agent !== "delegate" && agent !== "resume") throw new Error(usage);
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  const { signal } = controller;
  if (agent === "audit") {
    const actor = createActor(audit(team(repo)), { input: task });
    signal.addEventListener("abort", () => actor.stop(), { once: true });
    const reports = await toPromise(actor.start());
    signal.throwIfAborted();
    console.log(JSON.stringify(reports, null, 2));
    if (Object.values(reports).some(r => r.status !== "succeeded")) process.exitCode = 1;
  } else if (agent === "delegate" || agent === "resume") {
    const journal = values.save || previous ? openJournal(repo) : undefined;
    try {
      const saved = journal?.begin(task, previous);
      if (saved) console.error(JSON.stringify({ type: "run", id: saved.id }));
      const result = await delegate(await createCodex(), usage => team(repo, usage), task, signal, {
        saved, progress: values.progress ? event => console.error(JSON.stringify(event)) : undefined,
      });
      console.log(JSON.stringify(result, null, 2));
      if ("error" in result || result.children.some(r => r.status !== "succeeded")) process.exitCode = 1;
    } finally {
      journal?.close();
    }
  } else {
    const result = await team(repo).spawn({ agent, task }, { signal });
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== "succeeded") process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "Delegation failed.");
  process.exitCode = 1;
});
