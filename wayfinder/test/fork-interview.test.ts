import { expect, test } from "bun:test";
import { backend } from "../adapters/acp.ts";
import { checkpoint, readIdleCheckpoint } from "../adapters/sqlite.ts";
import { forkInterview } from "../application/fork-map.ts";
import type { Executor, State } from "../application/ports.ts";
import { open, projectState } from "../compose.ts";
import { release } from "../release.ts";
import { project } from "./subscriptions.ts";

const interview: State = {
  phase: "question", message: "Keep access until expiry?", integrated: [],
  conversation: [
    { role: "user", text: "Plan self-service cancellation." },
    { role: "assistant", text: "Keep access until expiry?" },
  ],
  notes: [{ kind: "term", title: "Expiry", context: "", body: "Last paid day." }],
  sourceFindings: [{ kind: "found", text: "Renewal dates are recorded.", unresolved: [] }],
};
const request = { role: "user" as const, text: "Yes, include annual plans." };
const goal = "Is this the right scope?\n\n**Monthly and annual plans.**";
const mapping: State = {
  ...interview, phase: "mapping", route: "wayfinder", message: goal,
  conversation: [...interview.conversation, request],
  map: {
    revision: 0, serial: 0, destination: "Cancel monthly and annual plans.", notes: "",
    questions: [], decisions: [], fog: [], conversation: [request, { role: "assistant", text: goal }],
  },
};

test("only an unanswered interview or survey before its first draft can take this path", () => {
  const map = mapping.map!;
  expect(forkInterview({ ...mapping, map: { ...map, revision: 1 } })).toBeUndefined();
  expect(forkInterview({ ...interview, phase: "blocked" })).toBeUndefined();
  for (const source of [
    { ...interview, approved: { revision: "old", build: true } },
    { ...interview, prototype: { kind: "logic" as const, brief: "Try this." } },
    { ...interview, setup: { kind: "unborn" as const, id: "old" } },
    { ...mapping, map: { ...map, serial: 1 } },
    { ...mapping, map: { ...map, conversation: [request] } },
    { ...mapping, map: { ...map, active: "access" } },
    { ...mapping, map: { ...map, pending: { id: "old", proposal: { type: "chart" as const, chart: {
      kind: "draft" as const, text: "Review", destination: "", notes: "", questions: [], reopen: [], fog: [],
    } } } } },
  ]) expect(() => forkInterview(source)).toThrow();
  const copy = forkInterview({ ...mapping, message: "Map overview", resumeFrom: 2 })!;
  expect(copy).toEqual(mapping);
  copy.map!.conversation[1].text = "Changed.";
  expect(map.conversation[1].text).toBe(goal);
});

for (const source of [interview, mapping]) {
  const stage = source.map ? "goal" : "interview";
  test("upgrade reopens the exact " + stage + " question and accepts the next answer once", async () => {
    using p = project();
    const { dir } = projectState(p.repo, p.dir);
    const old = checkpoint(dir, "old", release("previous", () => []), "workflow",
      { large: "l", medium: "m", small: "s" }, ["old"])!;
    old.save(source, source.map ? JSON.stringify({ parent: "private transcript" }) : "private transcript");
    old.close();
    const reply = { role: "user" as const, text: "Yes, web only." };
    const calls: string[] = [];
    const executor: Executor = async (job, _, _model, _cwd, _signal, _hooks, policy) => {
      calls.push(job.slot);
      expect(policy?.planning?.history).toBeUndefined();
      expect(policy?.planning?.resumeFrom).toBeUndefined();
      if (job.slot === "interview") {
        expect(job.conversation).toEqual([...source.conversation, reply]);
        expect(job.approvedNotes).toEqual(source.notes);
        return { kind: "question", text: "Allow undo?" };
      }
      if (job.slot !== "plan") throw new Error("Unexpected work.");
      expect(job.destination).toBe(source.map!.destination);
      expect(job.conversation).toEqual([...source.map!.conversation, reply]);
      return { kind: "clarify", text: "Include trials?", notes: "", destination: "", questions: [], fog: [], reopen: [] };
    };
    const options = { repo: p.repo, dir: p.dir, id: "new", check: ["true"], executor };
    const target = open(options);
    const signal = new AbortController().signal;
    const app = await backend([{ id: "workflow", name: "Test", images: false }], () => target)
      .open({ cwd: p.repo, id: "new", resume: false, signal, emit() {} });
    try {
      let output = "";
      await app.prompt({ input: "/upgrade old", images: [], signal, write(text) { output += text; } });
      expect(output).toContain(source.message);
      expect(target.state()).toEqual(source);
      expect(target.tickets.list()).toEqual([]);
    } finally { await app.close(); }
    const resumed = open({ ...options, resume: true });
    try {
      expect(await resumed.turn({ type: "resume" })).toEqual(source);
      expect(calls).toEqual([]);
      const next = await resumed.turn({ type: "say", text: reply.text });
      expect(calls).toEqual([source.map ? "plan" : "interview"]);
      expect(next.message).toBe(source.map ? "Include trials?" : "Allow undo?");
      expect(next.notes).toEqual(source.notes);
      expect(next.sourceFindings).toEqual(source.sourceFindings);
      if (source.map) {
        const back = await resumed.turn({ type: "back" });
        expect(back.conversation.slice(0, -1)).toEqual([...source.conversation, reply]);
        expect(back.resumeFrom).toBeUndefined();
      }
      expect(readIdleCheckpoint(dir, "old")).toEqual(source);
    } finally { await resumed.close(); }
  });
}
