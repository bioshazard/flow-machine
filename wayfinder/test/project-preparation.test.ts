import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectCommand } from "../adapters/project.ts";
import { open } from "../compose.ts";
import { project } from "./subscriptions.ts";

for (const command of ["prepare", "quickCheck"] as const) {
  const key = "flowmachine." + command;
  test(`only an explicit local ${key} command follows the project into linked worktrees`, () => {
    using p = project();
    const included = join(p.repo, "tracked.config");
    writeFileSync(included, `[flowmachine]\n${command} = [wrong]\n`);
    p.git("config", "--local", "include.path", included);
    expect(projectCommand(p.repo, command)).toBeUndefined();
    const argv = ["/path with spaces/bun", "run", command, "two words"];
    p.git("config", "--local", key, JSON.stringify(argv));
    const linked = join(p.dir, "other");
    p.git("worktree", "add", "-q", "--detach", linked, p.base);
    expect(projectCommand(linked, command)).toEqual(argv);
    expect(projectCommand(p.repo, command)).toEqual(argv);
    p.git("config", "--add", key, '["duplicate"]');
    expect(() => projectCommand(linked, command)).toThrow(`Set ${key} once`);
    for (const bad of ["", "bun install", "[]", '[" "]', '["bun",3]', '["bad\\u0000name"]']) {
      p.git("config", "--replace-all", key, bad);
      expect(() => projectCommand(p.repo, command)).toThrow("JSON array");
    }
  });

  test(`opening an effort pins ${key} without running it`, async () => {
    using p = project();
    const marker = join(p.repo, "ran");
    const argv = [process.execPath, "-e", "Bun.write(" + JSON.stringify(marker) + ", 'yes')"];
    p.git("config", "--local", key, JSON.stringify(argv));
    const options = { repo: p.repo, id: "local", dir: p.dir, check: ["true"] };
    const app = open(options);
    expect(app[command]).toEqual(argv);
    await app.close();
    const again = open({ ...options, resume: true });
    expect(again[command]).toEqual(argv);
    await again.close();
    p.git("config", "--local", key, '["true"]');
    expect(() => open({ ...options, resume: true })).toThrow("same project check");
    p.git("config", "--unset", key);
    expect(() => open({ ...options, resume: true })).toThrow("same project check");
    expect(existsSync(marker)).toBe(false);
  });
}

test("a quick check leaves final verification intact and cannot be added to an existing approval", async () => {
  using p = project();
  const options = { repo: p.repo, dir: p.dir, id: "provider", check: ["bun", "test"] };
  const first = open(options);
  expect(first.check).toEqual(["bun", "test"]);
  await first.close();
  p.git("config", "--local", "flowmachine.quickCheck", '["bun","run","verify"]');
  expect(() => open({ ...options, resume: true })).toThrow("same project check");
  const explicit = open({ ...options, id: "configured" });
  expect(explicit.quickCheck).toEqual(["bun", "run", "verify"]);
  expect(explicit.check).toEqual(["bun", "test"]);
  await explicit.close();
  p.git("config", "--local", "flowmachine.quickCheck", "invalid");
  expect(() => open({ ...options, id: "new" })).toThrow("Set flowmachine.quickCheck once");
});
