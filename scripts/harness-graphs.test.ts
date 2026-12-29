import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai";
import { openStore } from "../examples/granularity-gradient/database.ts";
import { factoryDefinition } from "../examples/orchestrator/definition.ts";
import { runFactory } from "../examples/orchestrator/factory.ts";
import { deliveries } from "../examples/orchestrator/sqlite.ts";
import { reviewDefinition, runReview } from "../examples/review/run.ts";
import { createPi } from "../lib/index.ts";
import { type Composition } from "../lib/runshape/core/index.ts";
import { sqliteRegistry } from "../lib/runshape/sqlite/index.ts";
import { compose } from "./compose.ts";

test("two graphs run the same published reviewer without the authoring catalog", async () => {
  const root = mkdtempSync(join(tmpdir(), "published-review-"));
  const repo = join(root, "repo"), path = join(root, "jobs.sqlite"), catalog = join(root, "authors.sqlite");
  try {
    const patch = reviewDefinition("critic");
    const reviewer = { ...patch.bindings.review, agents: ["Check the exact greeting."] };
    const db = new Database(catalog);
    const id = sqliteRegistry(db).publishHarness(reviewer, "team/review-v1");
    db.close();
    async function adopt(base: Composition) {
      const file = join(root, base.graph.entrypoint + ".json");
      writeFileSync(file, JSON.stringify(base));
      return await compose([file, "review", "--use", id, "--catalog", catalog]) as Composition;
    }
    const standalone = await adopt(patch), delivery = await adopt(factoryDefinition({ worker: "worker" }));
    rmSync(catalog);

    const item = { id: 1, title: "Greet", criteria: ["Say hello"] };
    const verdict = reply(JSON.stringify({
      decision: "approve", summary: "Matches", checks: [{ met: true, evidence: "+hello" }],
    }));
    const provider = createFauxCore({});
    provider.setResponses([
      verdict,
      reply(fauxToolCall("write", { path: "greeting", content: "hello\n" }), { stopReason: "toolUse" }),
      reply('{"decision":"candidate","summary":"Wrote greeting"}'), verdict,
    ]);
    const connect = async () => createPi(provider.getModel(), provider.streamSimple);
    const result = await runReview({ item, diff: "+hello\n" }, { composition: standalone, connect });
    expect(result.harness).toBe(id);

    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.org",
      "commit", "--allow-empty", "-qm", "base"], { cwd: repo });
    const backlog = openStore(path, "test");
    try { backlog.commit({ revision: 0, items: [{ ...item, kind: "ready", status: "active" }] }); }
    finally { backlog.close(); }
    const { report, pin } = await runFactory({ repo, path, project: "test", composition: delivery,
      artifacts: join(root, "artifacts"), limits: { maxItems: 1 }, connect });
    expect(report.jobs[0].outcome).toBe("reviewed");
    expect(pin.composition).not.toBe(result.composition);
    const store = deliveries(repo, path, "test");
    try {
      expect(store.trace(report.id).find(e => e.type === "harness.start" && e.slot === "review")?.harness).toBe(id);
      expect(sqliteRegistry(store.db).loadHarness(id)).toEqual(reviewer);
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);
