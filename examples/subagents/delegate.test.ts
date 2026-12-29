import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage as reply, fauxToolCall, type Usage } from "@earendil-works/pi-ai";
import { createPi } from "../../lib/index.ts";
import { createSubagents } from "../../lib/subagents/index.ts";
import { piExecutor } from "../../lib/subagents/adapters/pi.ts";
import { delegate } from "./delegate.ts";
import { openJournal } from "./journal.ts";

let root: string;
let journal: ReturnType<typeof openJournal>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-journal-"));
  journal = openJournal(root, root);
});
afterEach(() => {
  journal.close();
  rmSync(root, { recursive: true, force: true });
});

test("delegation records turn usage and resumes a completed conversation without replaying children", async () => {
  const parent = createFauxCore({});
  const child = createFauxCore({});
  const call = reply(fauxToolCall("subagent", { tasks: [{ agent: "scout", task: "inspect" }] }), { stopReason: "toolUse" });
  const answer = reply("parent answer");
  const finding = reply("important finding");
  let restored = "";
  parent.setResponses([call, answer, context => {
    restored = JSON.stringify(context.messages);
    return reply("remembered");
  }]);
  child.setResponses([finding]);
  const build = (usage: (id: string, usage: Usage) => void) => createSubagents({
    profiles: { scout: { description: "inspect", systemPrompt: "inspect" } },
    workspaces: {
      modes: ["memory"], resolve: () => "memory",
      async open() { return { workspace: "", finish: async () => undefined }; },
    },
    execute: piExecutor<string>(async () => createPi(child.getModel(), child.streamSimple), usage),
  });
  const pi = createPi(parent.getModel(), parent.streamSimple);
  const signal = new AbortController().signal;
  const saved = journal.begin("investigate");
  const events: string[] = [];
  const first = await delegate(pi, build, "investigate", signal, { saved, progress: e => events.push(e.type) });
  expect(first).toMatchObject({ answer: "parent answer", run: saved.id });
  expect(events).toEqual(["dispatch", "usage", "result", "usage", "usage"]);
  const turns = journal.show(saved.id).events.filter(event => event.type === "usage");
  expect(first.tokens.parent.totalTokens).toBe(turns[1].tokens.totalTokens + turns[2].tokens.totalTokens);
  expect(first.tokens[first.children[0].id].totalTokens).toBe(turns[0].tokens.totalTokens);
  expect(first.tokens.parent.totalTokens).toBeGreaterThan(0);
  journal.close();
  journal = openJournal(root, root);
  expect(journal.show(saved.id).events.map(event => event.type)).toEqual([...events, "answer"]);
  const next = journal.begin("recall", saved.id);
  const second = await delegate(pi, build, "recall", signal, { saved: next });
  expect(restored).toContain("parent answer");
  expect(restored).toContain("important finding");
  expect(second.children).toHaveLength(0);
  expect(journal.show(next.id).previous).toBe(saved.id);
  expect(journal.list()).toHaveLength(2);
});

test("unfinished runs preserve their events but cannot be resumed or read from a different repository", () => {
  const run = journal.begin("work");
  run.append({ type: "dispatch" });
  expect(journal.show(run.id).events).toHaveLength(1);
  expect(() => journal.begin("retry", run.id)).toThrow("no completed");
  const other = join(root, "other");
  mkdirSync(other);
  const isolated = openJournal(other, root);
  try {
    expect(isolated.list()).toHaveLength(0);
    expect(() => isolated.show(run.id)).toThrow("No saved run");
    expect(() => isolated.begin("retry", run.id)).toThrow("No saved run");
  } finally {
    isolated.close();
  }
});

test("recovery after SIGKILL restores the parent checkpoint and reconciles missing children once", async () => {
  const dir = join(root, "crash");
  mkdirSync(dir);
  const crashed = Bun.spawnSync([process.execPath, "-e", `
    import { openJournal } from "./journal.ts";
    const journal = openJournal(process.env.DIR, process.env.DIR);
    const run = journal.begin("investigate");
    run.checkpoint([{ role: "user", content: "prior evidence", timestamp: Date.now() }]);
    run.append({ type: "dispatch", id: "done", task: { agent: "scout" } });
    run.append({ type: "result", result: { id: "done", status: "succeeded", output: "found" } });
    run.append({ type: "dispatch", id: "lost", task: { agent: "worker" } });
    process.kill(process.pid, "SIGKILL");
  `], { cwd: import.meta.dir, env: { ...process.env, DIR: dir } });
  expect(crashed.signalCode).toBe("SIGKILL");
  const saved = openJournal(dir, dir);
  try {
    const { id } = saved.list()[0] as { id: string };
    const calls: string[] = [];
    const salvage = async (child: string) => { calls.push(child); return { patch: "partial.patch" }; };
    await saved.recover(id, salvage);
    await saved.recover(id, salvage);
    expect(calls).toEqual(["lost"]);
    const restored = JSON.stringify(saved.begin("continue", id).history);
    for (const value of ["prior evidence", "found", "interrupted", "partial.patch"]) expect(restored).toContain(value);
    const live = saved.begin("running");
    await expect(saved.recover(live.id, salvage)).rejects.toThrow("still owned");
  } finally { saved.close(); }
});
