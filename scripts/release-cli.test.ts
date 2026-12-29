import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { Composition, Evidence } from "../lib/runshape/core/index.ts";

test("orchestrator release CLI audits rejection separately and requires explicit rollback evidence", () => {
  const cwd = mkdtempSync(join(tmpdir(), "release-cli-"));
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_STATE_HOME: cwd, PI_GRADIENT_DB: join(cwd, "factory.sqlite") };
  if (process.geteuid) env.USER = "fake";
  function run(...args: string[]) {
    const cmd = [process.execPath, join(import.meta.dir, "../examples/orchestrator/release.ts"), ...args];
    const { exitCode, stdout, stderr } = Bun.spawnSync({ cmd, cwd, env });
    if (exitCode) throw new Error(stderr.toString());
    return JSON.parse(stdout.toString());
  }
  function publish(value: Composition): string {
    writeFileSync(join(cwd, "release.json"), JSON.stringify(value));
    return run("publish", "release.json").id;
  }
  let evaluation = 0;
  function evidence(composition: string, decision: Evidence["decision"]) {
    const data: Evidence = {
      composition, decision, evaluator: "reviewer", reference: `run-${++evaluation}`,
      scope: "terminal_process", evaluatedAt: Date.now(),
    };
    writeFileSync(join(cwd, "evidence.json"), JSON.stringify(data));
    return "evidence.json";
  }

  try {
    const release: Composition = run("definition");
    const a = publish(release);
    const b = publish({ ...release, limits: { ...release.limits, wallMs: release.limits.wallMs + 1 } });
    const actor = process.geteuid ? `uid:${process.geteuid()}` : userInfo().username;
    const first = run("move", "demo", "0", a, "start");
    expect(first).toMatchObject({ decision: "bootstrap", revision: 1, composition: a, actor });
    expect(() => run("move", "demo", "1", b, "failed check", evidence(b, "reject"))).toThrow(/rejected/i);
    expect(run("history", "demo")).toEqual([first]);
    const audit = run("audit", "demo");
    expect(audit).toHaveLength(2);
    expect(audit[0]).toEqual(first);
    expect(audit[1]).toMatchObject({
      decision: "rejection", revision: 1, previous: a, composition: b, actor, reason: "failed check",
      evidence: { composition: b, decision: "reject" },
    });

    const next = run("move", "demo", "1", b, "passed", evidence(b, "accept"));
    expect(next).toMatchObject({ decision: "promotion", revision: 2, composition: b });
    expect(() => run("rollback", "demo", "2", a, "missing")).toThrow(/rollback/i);
    expect(() => run("rollback", "demo", "2", a, "wrong release", evidence(a, "reject"))).toThrow(/evidence/i);
    const back = run("rollback", "demo", "2", a, "regression", evidence(b, "reject"));
    expect(back).toMatchObject({
      decision: "rollback", revision: 3, composition: a, previous: b, actor, reason: "regression",
      evidence: { composition: b, decision: "reject" },
    });
    expect(() => run("move", "demo", "3", b, "missing")).toThrow(/evidence/i);
    const again = run("move", "demo", "3", b, "passed again", evidence(b, "accept"));
    expect(again).toMatchObject({ decision: "promotion", revision: 4, composition: b });
    expect(run("history", "demo")).toEqual([first, next, back, again]);
    expect(run("audit", "demo")).toEqual([...audit, next, back, again]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15_000);
