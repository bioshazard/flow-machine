import { expect, test } from "bun:test";
import { gitIntegration } from "../adapters/git.ts";
import { CheckInterrupted } from "../application/ports.ts";
import { open } from "../compose.ts";
import { implement, project, testing } from "./subscriptions.ts";

for (const mode of ["question", "edited", "interrupted"] as const) {
  test("an implementer's requested review follows the checked commit · " + mode, async () => {
    using p = project();
    const checked: string[] = [], reviewed: string[] = [];
    const app = open({
      ...p, id: "review", model: "scripted", check: [process.execPath, "check.js"],
      integration(options) {
        const git = gitIntegration(options);
        return { ...git, async inspect(base, head, signal) {
          checked.push(head);
          if (mode === "interrupted" && checked.length === 1) throw new CheckInterrupted("io", "EIO", "Interrupted.");
          return git.inspect(base, head, signal);
        } };
      },
      async executor(job, _, _model, cwd, _signal, _hooks, policy) {
        if (job.slot === "interview") return { kind: "ticket", text: "Cancel renewal.", testing };
        if (job.slot === "implement") {
          implement(cwd!, "A");
          const request = policy!.reviewChange!;
          if (mode === "interrupted") await expect(request()).rejects.toThrow("EIO");
          else {
            const report = await request();
            expect(report.head).toBe(checked[0]);
            expect(report.spec.summary).toBe("Checked renewal.");
            expect(report.standards.summary).toBe("Checked conventions.");
            report.spec.question = ""; // The caller cannot rewrite the machine's record.
            await expect(request()).rejects.toThrow("already requested");
            if (mode === "edited") implement(cwd!, "B");
          }
          return { kind: "candidate", text: job.ticket.title };
        }
        expect(policy?.reviewChange).toBeUndefined();
        if (job.slot === "standardsReview") return { summary: "Checked conventions.", observations: [], findings: [] };
        if (job.slot !== "specReview") throw new Error(job.slot);
        reviewed.push(job.head);
        expect(job.checks).toContain("subscription checks passed");
        expect(job.verifiedCommits.at(-1)?.commit).toBe(job.head);
        return { summary: "Checked renewal.", findings: [], question: mode === "question" ? "Who may cancel?" : "" };
      },
    });
    try {
      const plan = await app.turn({ type: "say", text: "Cancel renewal." });
      const result = await app.turn({ type: "approve", revision: plan.revision!, build: true });
      expect(result.phase).toBe(mode === "question" ? "decision" : "delivered");
      if (mode === "question") expect(result.decision?.question).toBe("Who may cancel?");
      const head = p.git("rev-parse", app.branch);
      expect(result.reviews?.map(r => r.head)).toEqual([head]);
      expect(checked).toEqual(mode === "question" ? [head] : [checked[0], head]);
      expect(reviewed).toEqual(mode === "edited" ? [checked[0], head] : [head]);
      if (mode === "edited") expect(head).not.toBe(checked[0]);
    } finally { await app.close(); }
  });
}
