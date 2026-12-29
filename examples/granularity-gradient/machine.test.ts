import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFauxCore, fauxAssistantMessage as reply, fauxToolCall,
  getSystemMessageText, type FauxResponseStep,
} from "@earendil-works/pi-ai";
import { createActor, toPromise } from "xstate";
import { createPi } from "../../lib/index.ts";
import { openStore, type Store } from "./database.ts";
import { active, commands, inspect, validate, type Backlog } from "./gradient.ts";
import { maintenance } from "./machine.ts";
import { stagingArea } from "./tools.ts";

let store: Store;
beforeEach(() => { store = openStore(":memory:", "test"); });
afterEach(() => store.close());

const script = (code: string) => reply(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
const create = script('await tools.list({}); return await tools.create({title:"Export data"})');
const apply = reply('{"action":"apply","summary":"Proposed export."}');

function run(responses: FauxResponseStep[], dryRun = false, instruction = "Track export") {
  const provider = createFauxCore({});
  provider.setResponses(responses);
  const machine = maintenance(store, async () => createPi(provider.getModel(), provider.streamSimple));
  const actor = createActor(machine, { input: { instruction, dryRun } });
  return { result: toPromise(actor.start()), actor, state: provider.state };
}

test("an empty backlog needs no model, writes or default content", async () => {
  const { result, actor, state } = run([], false, "");
  expect((await result).items).toEqual([]);
  expect(state.callCount).toBe(0);
  expect(actor.getSnapshot().value).toBe("unchanged");
  expect(store.read()).toEqual({ revision: 0, items: [] });
});

test("Pi receives the skill and can stage multiple scripts for one commit", async () => {
  let system = "";
  const { result, actor } = run([
    context => {
      const first = context.messages[0];
      if (first.role === "system") system = getSystemMessageText(first);
      return create;
    },
    script('return await tools.revise({id:1,kind:"ready",criteria:["A file downloads"]})'),
    apply,
  ]);
  const output = await result;
  expect(system).toContain(await Bun.file(join(import.meta.dir, "SKILL.md")).text().then(s => s.trim()));
  expect(actor.getSnapshot().value).toBe("saved");
  expect(output.gradient).toEqual({ count: 1, ready: 1, gaps: [] });
  expect(store.read().revision).toBe(1);
  expect(store.read().items[0].criteria).toEqual(["A file downloads"]);
});

test("preview and hold both leave the database untouched", async () => {
  const preview = run([create, apply], true);
  expect((await preview.result).items).toHaveLength(1);
  expect(preview.actor.getSnapshot().value).toBe("preview");
  const hold = run([create, reply('{"action":"hold","summary":"Need clarification."}')]);
  expect((await hold.result).items).toHaveLength(0);
  expect(hold.actor.getSnapshot().value).toBe("unchanged");
  expect(store.read().revision).toBe(0);
});

test("failed script or invalid final response cannot commit earlier edits", async () => {
  await expect(run([create, script('throw Error("failed")'), apply]).result).rejects.toThrow("successful script");
  await expect(run([create, reply('{"action":"execute","summary":"invalid"}')]).result).rejects.toThrow("schema");
  expect(store.read().revision).toBe(0);
});

test("sandbox rolls back a whole failed batch and rejects project overrides", async () => {
  const stage = stagingArea([]);
  const call = (code: string) => stage.tool.execute("test", { code });
  await expect(call('await tools.create({title:"A"}); await tools.list({project:"other"})'))
    .rejects.toThrow("Invalid arguments");
  await expect(call('await tools.create({title:"B",kind:"ready"})')).rejects.toThrow("criteria");
  await call("return await tools.list({})");
  expect(stage.proposal()).toEqual([]);
});

test("refinement keeps lineage, order and coarse remainder across moves and retirement", () => {
  const items: Backlog = [];
  const ops = commands(items);
  function op(name: string, input: object) {
    const result = ops.find(c => c.name === name)!.execute(input);
    validate(items);
    return result;
  }
  op("create", { title: "Export" });
  op("create", { title: "Import" });
  op("refine", { id: 1, children: [
    { title: "CSV", kind: "ready", criteria: ["Downloads"] },
    { title: "Additional formats" },
  ] });
  expect(active(items).map(i => i.id)).toEqual([3, 4, 2]);
  expect(op("ready", {})).toEqual([items[0]]);
  expect(op("get", { id: 3 })).toMatchObject({ ancestors: [{ id: 1, status: "refined" }] });
  op("reorder", { id: 2, position: 1 });
  expect(active(items).map(i => i.id)).toEqual([2, 3, 4]);
  op("retire", { id: 2 });
  expect(active(items).map(i => i.id)).toEqual([3, 4]);
  expect(() => op("revise", { id: 2, title: "Reimport" })).toThrow("archived");
  expect(() => op("create", { title: "X", project: "outside" })).toThrow("Invalid arguments");
});

test("position drives the target without destroying useful detail", () => {
  const items: Backlog = [];
  const add = commands(items).find(c => c.name === "create")!;
  for (let n = 1; n <= 8; n++) add.execute({ title: String(n), kind: "outcome" });
  expect(inspect(items).gaps.map(gap => [gap.position, gap.target])).toEqual([
    [1, "ready"], [2, "ready"], [3, "ready"], [8, "intent"],
  ]);
  expect(items[7].kind).toBe("outcome");
});

test("project isolation and stale writes across independent SQLite connections", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-gradient-"));
  const path = join(dir, "test.sqlite");
  const a = openStore(path, "a");
  const other = openStore(path, "b");
  const concurrent = openStore(path, "a");
  try {
    const snapshot = a.read();
    commands(snapshot.items).find(c => c.name === "create")!.execute({ title: "Only A" });
    expect(a.commit(snapshot)).toBe(1);
    expect(() => concurrent.commit(snapshot)).toThrow("changed");
    const stale = concurrent.read();
    expect(stale.items[0].title).toBe("Only A");
    expect(a.commit(a.read())).toBe(2);
    expect(() => concurrent.commit(stale)).toThrow("changed");
    expect(other.read()).toEqual({ revision: 0, items: [] });
  } finally {
    a.close();
    other.close();
    concurrent.close();
    rmSync(dir, { recursive: true });
  }
});

test("CLI selects the namespace from the environment and keeps previews out of SQLite", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-gradient-cli-"));
  function cli(project: string, ...args: string[]) {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), ...args], {
      env: { ...process.env, PI_PROJECT: project, PI_GRADIENT_DB: join(dir, "test.sqlite") },
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return JSON.parse(result.stdout.toString());
  }
  try {
    expect(cli("", "list")).toEqual({ project: "default", revision: 0, result: [] });
    expect(cli("one", "add", "Export")).toMatchObject({ project: "one", revision: 1 });
    expect(cli("one", "retire", "1", "--dry-run").state).toBe("preview");
    expect(cli("one", "list").result).toHaveLength(1);
    expect(cli("two", "list").result).toEqual([]);
    expect(cli(" ", "list").result).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
