import { expect, test } from "bun:test";
import { existsSync, utimesSync } from "node:fs";
import { open } from "../compose.ts";
import { implement, project } from "./subscriptions.ts";

test("after SIGKILL, resume keeps the landed ticket and replaces only the interrupted checkout", async () => {
  using p = project();
  const options = { repo: p.repo, dir: p.dir, id: "crash", model: "scripted", check: [process.execPath, "check.js"] };
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { open } from "../compose.ts";
    import { implement, spec, tickets } from "./subscriptions.ts";
    const editing = Promise.withResolvers();
    const app = open({
      ...${JSON.stringify(options)},
      async executor(job, _instructions, _model, cwd) {
        if (job.slot === "interview") return { kind: "spec", text: spec.title };
        if (job.slot === "spec") return spec;
        if (job.slot === "slice") return { tickets: tickets.map(t => ({ ...t, dependsOn: [] })) };
        if (job.ticket.id === "A") {
          await editing.promise;
          implement(cwd, "A");
          return { kind: "candidate", text: "Cancel" };
        }
        await Bun.write(cwd + "/unfinished", "partial edit");
        editing.resolve();
        while (!app.state().head) await Bun.sleep(10);
        process.kill(process.pid, "SIGKILL");
      },
    });
    const tests = await app.turn({ type: "say", text: spec.title });
    const plan = await app.turn({ type: "confirmTesting", id: tests.testingId });
    await app.turn({ type: "approve", revision: plan.revision, build: true });
  `], { cwd: import.meta.dir, timeout: 10_000 });
  expect(child.signalCode, child.stderr.toString()).toBe("SIGKILL");
  const worktrees = () => p.git("worktree", "list", "--porcelain", "-z").split("\0")
    .filter(s => s.startsWith("worktree ")).map(s => s.slice("worktree ".length));
  const [primary, orphan] = worktrees();
  expect(existsSync(orphan + "/unfinished")).toBe(true);
  const unrelated = p.dir + "/other-checkout";
  p.git("worktree", "add", "-q", "--detach", unrelated, "HEAD");

  // Only this disposable effort's dead lock should age past the stale timeout.
  const locks = [...new Bun.Glob("flow-machine/wayfinder/*/*.lock").scanSync({ cwd: p.dir, absolute: true, onlyFiles: false })];
  expect(locks).toHaveLength(1);
  utimesSync(locks[0], 1, 1);
  const retried: string[] = [];
  const app = open({
    ...options, resume: true,
    async executor(job, _instructions, _model, cwd) {
      if (job.slot === "implement") {
        retried.push(job.ticket.id);
        implement(cwd!, job.ticket.id);
        return { kind: "candidate", text: "Undo" };
      }
      if (job.slot === "specReview") return { findings: [], question: "", summary: "OK" };
      if (job.slot === "standardsReview") return { findings: [], observations: [], summary: "OK" };
      throw new Error("Unexpected replay of " + job.slot);
    },
  });
  try {
    const first = p.git("rev-parse", app.branch);
    const result = await app.turn({ type: "resume" });
    expect(result.phase).toBe("delivered");
    expect(retried).toEqual(["B"]);
    expect(p.git("rev-parse", app.branch + "^")).toBe(first);
    expect(worktrees()).toEqual([primary, unrelated]);
    expect(existsSync(orphan)).toBe(false);
  } finally { app.close(); }
}, 20_000);
