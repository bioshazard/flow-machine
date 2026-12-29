import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFauxCore, fauxAssistantMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import { reviewDefinition, runReview } from "../examples/review/run.ts";
import { createPi } from "../lib/index.ts";
import { compositionId, harnessId, loadSkillTool, systemPrompt, type Composition, type Harness } from "../lib/runshape/core/index.ts";
import { compose as build } from "./compose.ts";

test("discovery captures activation choices without adding tools or allowing model-disabled skills", async () => {
  const root = mkdtempSync(join(tmpdir(), "skill-modes-"));
  try {
    const base = reviewDefinition("critic");
    const file = join(root, "base.json");
    const compose = (...args: string[]) => build([file, "review", "--extract", "--discover", root, ...args]) as Promise<Harness>;
    const style = "---\nname: style\ndescription: Check style\n---\nStyle guide";
    const ids = "---\nname: ids\ndescription: Check IDs\ndisable-model-invocation: true\n---\nKeep 007";
    await Bun.write(join(root, ".agents/skills/style/SKILL.md"), style);
    await Bun.write(join(root, ".pi/skills/ids/SKILL.md"), ids);
    await Bun.write(file, JSON.stringify(base));
    await expect(compose("--available-skill", "style")).rejects.toThrow("load_skill");
    await expect(compose("--available-skill", "ids")).rejects.toThrow("disables model invocation");
    await expect(compose("--skill", "ids", "--manual-skill", "ids")).rejects.toThrow("Duplicate skill");

    // Give this test harness an explicit reader so both activation modes can coexist.
    const h = base.bindings.review;
    h.tools = [loadSkillTool];
    h.limits.toolCalls = 1;
    await Bun.write(file, JSON.stringify(base));
    const captured = await compose("--available-skill", "style", "--manual-skill", "ids");
    expect(captured).toEqual({ ...h, skillCatalog: [
      { name: "style", description: "Check style", mode: "available", body: style },
      { name: "ids", description: "Check IDs", mode: "manual", body: ids },
    ] });
    expect(systemPrompt(captured)).not.toContain("Keep 007");
    expect(systemPrompt(captured, "ids")).toContain("Keep 007");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a reviewer keeps only the guidance and injected skill selected at composition", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "discovery-"));
  function write(path: string, text: string) {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  function compose(...args: string[]) {
    const cmd = [process.execPath, join(import.meta.dir, "compose.ts"), ...args];
    const env = { ...process.env, PI_CODING_AGENT_DIR: join(cwd, "personal") };
    const { exitCode, stdout, stderr } = Bun.spawnSync({ cmd, cwd, env });
    if (exitCode) throw new Error(stderr.toString());
    return JSON.parse(stdout.toString());
  }

  try {
    const base = reviewDefinition("critic");
    const skill = [
      "---", "name: ids", "description: Check IDs", "disable-model-invocation: true", "allowed-tools: Bash",
      "---", "Preserve leading zeroes.", "",
    ].join("\n");
    write("base.json", JSON.stringify(base));
    write("AGENTS.md", "Outside project");
    write(".agents/skills/ids/SKILL.md", "---\nname: ids\ndescription: Outside project\n---\nAmbient");
    write("personal/AGENTS.md", "Personal");
    write("project/AGENTS.md", "Project");
    write("project/backend/AGENTS.md", "Backend");
    write("project/frontend/AGENTS.md", "Frontend");
    write("project/.pi/skills/accounts/SKILL.md", skill);
    write("project/.agents/skills/style/SKILL.md", "---\nname: style\ndescription: Check style\n---\nUnselected");

    const target = ["base.json", "review"];
    const scope = (root: string) => ["--discover", root, "--cwd", "backend"];
    expect(compose(...target)).toEqual(base);
    const preview = compose(...scope("project"));
    expect(preview.agents).toEqual(["AGENTS.md", "backend/AGENTS.md"]);
    expect(preview.skills).toHaveLength(2);
    expect(preview.skills).toContainEqual({
      name: "ids", path: ".pi/skills/accounts/SKILL.md", description: "Check IDs", disableModelInvocation: true,
    });
    expect(compose(...target, ...scope("project"), "--skill", "ids", "--extract"))
      .toEqual({ ...base.bindings.review, skills: [skill] });
    write("team.md", "Team override");
    expect(compose(...target, ...scope("project"), "--inherit", "--agents", "team.md", "--extract"))
      .toEqual({ ...base.bindings.review, agents: ["Project", "Backend", "Team override"] });
    expect(() => compose(...target, "--inherit")).toThrow("require --discover");
    expect(() => compose(...target, ...scope("project"))).toThrow("Select --inherit or --skill");

    const capture = (root: string): Composition => compose(...target, ...scope(root), "--inherit", "--skill", "ids");
    const composition = capture("project");
    const id = harnessId(composition.bindings.review);
    expect(composition.bindings.review).toEqual({ ...base.bindings.review, agents: ["Project", "Backend"], skills: [skill] });
    expect(() => compose(...target, ...scope("project"), "--inherit", "--use", id, "--catalog", "unused.sqlite"))
      .toThrow("pinned harness");

    const moved = join(cwd, "moved");
    renameSync(join(cwd, "project"), moved);
    expect(compositionId(capture("moved"))).toBe(compositionId(composition));
    write("moved/backend/AGENTS.md", "New rule");
    expect(harnessId(capture("moved").bindings.review)).not.toBe(id);
    rmSync(join(moved, ".pi"), { recursive: true });
    expect(() => capture("moved")).toThrow("Unknown workspace skill: ids");
    rmSync(moved, { recursive: true });

    const provider = createFauxCore({});
    provider.setResponses([({ messages }) => {
      const system = messages[0];
      if (system.role !== "system") throw new Error("Missing reviewer prompt.");
      expect(getSystemMessageText(system)).toBe(["Project", "Backend", skill, base.bindings.review.instructions].join("\n\n"));
      return fauxAssistantMessage(JSON.stringify({ decision: "changes_requested", summary: "Lost zeroes", checks: [] }));
    }]);
    const result = await runReview({ item: { id: 1, title: "ID", criteria: ["Keep 007"] }, diff: "-007\n+7" }, {
      composition, connect: async () => createPi(provider.getModel(), provider.streamSimple),
    });
    expect(result.harness).toBe(id);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}, 15_000);
