#!/usr/bin/env bun
import { parseArgs } from "node:util";
import type { Artifact } from "./agents.ts";
import { runFactory } from "./factory.ts";
import { deliveries } from "./sqlite.ts";

const usage = `bun examples/orchestrator/cli.ts <command>
  supervise [--max-items N] [--max-tokens N] [--label NAME] [--request KEY]
  supervise --resume <batch-id>    Continue with the pinned release and limits
  batches | trace <batch-id>       List processes or inspect a process trace
  run [--label NAME]               Deliver one ready item
  runs | show <id>                 List deliveries or inspect an individual patch and review
  resume <id> | stop <id>          Recover or close a paused delivery`;

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const [id, extra] = args;
  if (!command || command === "-h" || command === "--help") return console.log(usage);
  const repo = process.cwd();
  const print = (data: unknown) => console.log(JSON.stringify(data, null, 2));
  let resume: string | undefined;
  if (command !== "supervise" && command !== "run") {
    if (extra || (["show", "resume", "stop", "trace"].includes(command) !== !!id)) throw new Error(usage);
    const store = deliveries<Artifact>(repo);
    try {
      if (command === "batches") return print(store.batch.list());
      if (command === "runs") return print(store.list());
      if (command === "trace") return print(store.trace(id));
      if (command === "show") return print(store.show(id));
      if (command === "stop") {
        const job = store.claim(id)!;
        return print(job.outcome ? job : store.finish(job, "blocked"));
      }
      if (command !== "resume") throw new Error(usage);
      const job = store.show(id);
      if (job.outcome) return print(job);
      const batch = store.batch.list().find(b => b.deliveries.includes(id));
      if (!batch?.selection) throw new Error("No release pin for this delivery. Use the original checkout to recover.");
      if (batch.limits.maxItems > 1) throw new Error(`Resume the supervisor with supervise --resume ${batch.id}`);
      resume = batch.id;
    } finally { store.close(); }
  }
  const { values } = parseArgs({
    args: resume ? [] : args, options: {
      "max-items": { type: "string" }, "max-tokens": { type: "string" },
      resume: { type: "string" }, label: { type: "string" }, request: { type: "string" },
    },
  });
  if (command === "run" && Object.keys(values).some(k => k !== "label")) throw new Error(usage);
  if (values.resume !== undefined && (!values.resume || Object.keys(values).length > 1)) throw new Error(usage);
  resume ??= values.resume;
  const { project, pin, runs, report } = await runFactory({
    repo, resume, label: values.label, request: values.request,
    limits: resume ? undefined : {
      maxItems: command === "run" ? 1 : Number(values["max-items"] ?? 3),
      ...(values["max-tokens"] !== undefined && { maxTokens: Number(values["max-tokens"]) }),
    },
    onStart: id => console.error("Batch " + id),
  });
  const data = command === "supervise" ? report : report.jobs[0] ?? { outcome: "no_ready_item" };
  print({ project, pin, runs, ...data });
  if (["blocked", "changes_requested", "stale"].includes(report.stop)) process.exitCode = 1;
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "Delivery failed.");
  process.exitCode = 1;
});
