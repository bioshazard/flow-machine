import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { open } from "../compose.ts";
import { project, spec, tickets } from "./subscriptions.ts";

for (const outcome of ["candidate", "question", "blocked"] as const) {
  test("pausing during integration preserves a sibling's " + (outcome === "blocked" ? "blocker" : outcome), async () => {
    using p = project();
    const release = Promise.withResolvers<void>();
    const workers: string[] = [];
    let started = false;
    const build = { started() { started = true; }, pausing: false };
    const app = open({
      ...p, id: "pause", model: "scripted", check: ["true"],
      onStep(step) {
        if (step === "integrate") {
          build.pausing = true;
          release.resolve();
        }
        return () => {};
      },
      async executor(job, _, _model, cwd) {
        switch (job.slot) {
          case "interview": return { kind: "spec", text: spec.title };
          case "spec": return spec;
          case "slice": return { tickets: [tickets[0], { ...tickets[1], dependsOn: [] },
            { id: "C", title: "Send receipt", body: "Show the end date.", dependsOn: ["A"] }] };
          case "implement": {
            expect(started).toBe(true);
            workers.push(job.ticket.id);
            if (job.ticket.id === "B") {
              await release.promise;
              if (outcome !== "candidate") return { kind: outcome, text: "Missing renewal date." };
            }
            writeFileSync(join(cwd!, job.ticket.id), job.ticket.title);
            return { kind: "candidate", text: "Done." };
          }
          case "specReview": return { summary: "OK", findings: [], question: "" };
          case "standardsReview": return { summary: "OK", findings: [], observations: [] };
        }
      },
    });
    try {
      const tests = await app.turn({ type: "say", text: spec.title });
      const plan = await app.turn({ type: "confirmTesting", id: tests.testingId! });
      const stopped = await app.turn({ type: "approve", revision: plan.revision!, build: true }, undefined, undefined, build);
      expect(workers.sort()).toEqual(["A", "B"]);
      expect(stopped.integrated).toMatchObject([{ id: "A" }]);
      expect(app.state()).toEqual(stopped);
      if (outcome !== "candidate") {
        expect(stopped.phase).toBe(outcome === "question" ? "decision" : "blocked");
        expect(stopped.message).toContain("Missing renewal date.");
        return;
      }
      expect(stopped).toMatchObject({ phase: "working", prepared: [{ id: "B" }], message: "Build paused." });
      const result = await app.turn({ type: "resume" });
      expect(result.phase).toBe("delivered");
      expect(result.integrated[1].worker?.commit).toBe(stopped.prepared![0].candidate);
      expect(workers).toEqual(["A", "B", "C"]);
    } finally { await app.close(); }
  }, 20_000);
}
