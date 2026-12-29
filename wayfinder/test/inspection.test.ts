import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { backend } from "../adapters/acp.ts";
import { open, workflowModel } from "../compose.ts";
import { project, testing } from "./subscriptions.ts";

test.each(["candidate timeout", "final I/O error"])("%s stays inspectable across reconnect until verification passes", async mode => {
  using p = project();
  let jobs = 0, attempts = 0;
  const final = mode === "final I/O error";
  // A candidate needs a new edit. The integrated commit only needs the environment to recover.
  const ready = final ? join(p.dir, "disk-ready") : "ready";
  const diagnostic = final ? "SQLiteError: disk I/O error"
    : "(fail) keeps access [16233.69ms]\n  ^ this test timed out after 15000ms.\n 762 pass\n 1 skip\n 1 fail";
  const check = [process.execPath, "-e", `
    if (!require("fs").existsSync(${JSON.stringify(ready)})) {
      console.error("(pass) internal detail\\n" + ${JSON.stringify(diagnostic)});
      process.exit(1);
    }
    console.log("raw successful output");
  `];
  const quickCheck = final ? [process.execPath, "-e", "void 0"] : undefined;
  const provider = backend([{ id: workflowModel, name: "Workflow", images: false }], options =>
    open({ ...options, dir: p.dir, check, quickCheck, async executor(job, _, _model, cwd) {
      jobs++;
      if (job.slot === "interview") return { kind: "small", text: "Keep paid access.", testing };
      if (job.slot === "implement") {
        writeFileSync(join(cwd!, ++attempts === 1 ? "draft" : "ready"), "change");
        return { kind: "candidate", text: "Ready" };
      }
      if (job.slot === "standardsReview") return { summary: "Standards report", findings: [], observations: [] };
      if (job.slot === "specReview") return { summary: "Spec report", findings: [], question: "" };
      throw new Error("Unexpected " + job.slot);
    } }));
  const signal = new AbortController().signal;
  const connect = (resume: boolean) => provider.open({ id: "inspect", cwd: p.repo, resume, signal, emit() {} });
  let session = await connect(false);
  async function send(input: string) {
    let response = "";
    await session.prompt({ input, signal, images: [], write(chunk) { response += chunk; }, choose: async () => "build" });
    return response;
  }
  try {
    const blocked = await send("Keep access until expiry");
    expect(blocked).toContain(final ? "I/O error" : "keeps access");
    expect(blocked).toContain(final ? "recheck" : "15s");
    expect(blocked).toContain("/checks");
    expect(blocked).not.toContain("internal detail");
    expect(blocked).not.toContain("Keep paid access.");
    await session.close();
    session = await connect(true);
    expect(JSON.stringify(session.history)).not.toContain("internal detail");
    const details = await send("/checks");
    expect(details).toContain("(pass) internal detail");
    expect(details).toContain(diagnostic);
    expect(jobs).toBe(2);
    if (final) {
      expect(await send("/tickets")).toContain("integrated");
      writeFileSync(ready, "");
    }
    const delivered = await send("/resume");
    expect(delivered).toContain("Checks passed");
    expect(delivered).not.toContain("raw successful output");
    expect(delivered).not.toContain("Standards report");
    expect(await send("/checks")).toBe("raw successful output");
    expect(await send("/reviews")).toContain("Standards report");
    expect(jobs).toBe(final ? 4 : 5);
    expect(attempts).toBe(final ? 1 : 2);
  } finally { await session.close(); }
}, 20_000);

test.each(["binary", "diff", "standards"] as const)("a passing check survives a %s review limit without claiming delivery or retrying", async reason => {
  using p = project();
  if (reason === "standards") {
    writeFileSync(join(p.repo, "AGENTS.md"), "x".repeat(64_001));
    p.git("add", "AGENTS.md");
    p.git("commit", "-qm", "Add project rules");
  }
  const steps: string[] = [];
  const start = () => open({
    ...p, id: "bounded-review", model: "scripted",
    quickCheck: ["true"], check: [process.execPath, "-e", 'console.log("combined check passed")'],
    onStep(step) { return status => steps.push(step + "." + status); },
    async executor(job, _, _model, cwd) {
      if (job.slot === "interview") return { kind: "small", text: "Update the fixture.", testing };
      if (job.slot !== "implement") throw new Error("No reviewer should get an incomplete diff.");
      const body = reason === "diff" ? "a".repeat(240_001) : reason === "binary" ? "a\0b" : "change";
      writeFileSync(join(cwd!, "fixture"), body);
      return { kind: "candidate", text: "Ready" };
    },
  });
  let app = start();
  try {
    const plan = await app.turn({ type: "say", text: "Update the fixture." });
    const result = await app.turn({ type: "approve", revision: plan.revision!, build: true });
    expect(result).toMatchObject({ phase: "blocked", reviewBlock: reason, checks: expect.stringContaining("combined check passed") });
    expect(result.reviews).toBeUndefined();
    expect(app.tickets.read("delivery", "small")?.status).toBe("integrated");
    app.close();
    app = start();
    expect(await app.turn({ type: "resume" })).toEqual(result);
    expect(steps.filter(s => s.startsWith("check."))).toEqual(["check.completed"]);
  } finally { app.close(); }
}, 20_000);
