import { expect, test } from "bun:test";
import type { Activity } from "./agent-session.ts";
import { flowActivity } from "./flow-activity.ts";

test("a measured turn belongs to the harness that opened it, even on another async chain", () => {
  const events: Activity[] = [];
  const flow = flowActivity(e => events.push(e), { harness: {}, tool: {} });
  const trace = (type: string, invocation: string, fields = {}) =>
    flow.trace({ run: "r", at: 0, type, invocation, slot: "agent", ...fields });
  trace("harness.start", "main");
  flow.within("child", () => trace("harness.start", "worker"));
  trace("turn", "worker", { tokens: 999 }); // Spend alone says nothing about the window.
  trace("turn", "worker", { contextUsed: 12, contextSize: 100, content: "private" });
  trace("harness.end", "worker");
  trace("turn", "worker", { contextUsed: 99, contextSize: 100 });
  flow.within("other", () => trace("turn", "main", { contextUsed: 42, contextSize: 200 }));
  expect(events).toEqual([
    { type: "context", childId: "child", used: 12, size: 100 },
    { type: "context", childId: undefined, used: 42, size: 200 },
  ]);
});

test("the public timeline uses labels and closes activity under the worker that started it", () => {
  const events: Activity[] = [];
  const flow = flowActivity(e => events.push(e), {
    harness: { draft: "Draft the spec" },
    tool: { read: { title: "Read a file", kind: "read" } },
  });
  const trace = (type: string, fields: Record<string, string>) =>
    flow.trace({ run: "run", at: 0, invocation: "job", type, ...fields });

  trace("harness.start", { slot: "draft" });
  trace("input", { digest: "private" });
  trace("tool", { call: "hidden", name: "private" });
  trace("call.end", { call: "hidden", kind: "tool", status: "completed" });
  flow.within("one", () => trace("tool", { call: "file", name: "read", request: "private" }));
  flow.within("two", () => trace("call.end", { call: "file", kind: "tool", status: "cancelled", response: "private" }));
  trace("harness.end", { status: "exhausted" });

  expect(events).toMatchObject([
    { id: "job", name: "flow.draft", status: "running", title: "Draft the spec" },
    { id: "file", childId: "one", status: "running", title: "Read a file" },
    { id: "file", childId: "one", status: "cancelled" },
    { id: "job", status: "failed" },
  ]);
  expect(JSON.stringify(events)).not.toContain("private");
});

test("selected details stay on their calls across parent, nested workers and cancellation", () => {
  const events: Activity[] = [];
  const flow = flowActivity(e => events.push(e), { harness: {}, tool: { edit: { title: "Edit file", kind: "edit" } } });
  function start(call: string) {
    flow.trace({ run: "run", at: 1, type: "tool", call, name: "edit" },
      { title: "Edit " + call, input: { path: call } });
  }
  function end(call: string, status: string, report?: string) {
    flow.trace({ run: "run", at: 2, type: "call.end", kind: "tool", call, status }, report);
  }
  flow.within("one", () => start("a.ts"));
  flow.within("one", () => flow.within("two", () => start("b.ts")));
  flow.within("two", () => end("a.ts", "failed", "Expected exactly one match."));
  end("b.ts", "cancelled");
  end("b.ts", "completed", "Late result");
  start("parent.ts");
  end("parent.ts", "completed", "Parent result");
  expect(events).toMatchObject([
    { childId: "one", title: "Edit a.ts", input: { path: "a.ts" } },
    { childId: "two", title: "Edit b.ts", input: { path: "b.ts" } },
    { childId: "one", status: "failed", report: "Expected exactly one match." },
    { childId: "two", status: "cancelled" },
    { childId: undefined, title: "Edit parent.ts", input: { path: "parent.ts" } },
    { childId: undefined, status: "completed", report: "Parent result" },
  ]);
  expect(events[3]).not.toHaveProperty("report");
  expect(JSON.stringify(events)).not.toContain("Late result");
});

test("tools without labels need explicit display data and only selected calls can carry reports", () => {
  const events: Activity[] = [];
  const flow = flowActivity(e => events.push(e), { harness: {}, tool: { list: { title: "List files" } } });
  const start = { run: "run", at: 1, type: "tool", request: "private request" };
  const end = { run: "run", at: 2, type: "call.end", kind: "tool", status: "completed", response: "private result" };
  flow.trace({ ...start, call: "one", name: "search" }, { title: "Search docs", input: { path: "docs" } });
  flow.trace({ ...start, call: "two", name: "list" });
  flow.trace({ ...start, call: "three", name: "unknown" });
  flow.trace({ ...end, call: "one" }, "2 matches");
  flow.trace({ ...end, call: "two" }, "private");
  flow.trace({ ...end, call: "three" }, "private");
  expect(events).toMatchObject([
    { id: "one", title: "Search docs", input: { path: "docs" }, kind: "other" },
    { id: "two", title: "List files" },
    { id: "one", report: "2 matches" },
    { id: "two", status: "completed" },
  ]);
  expect(JSON.stringify(events)).not.toContain("private");
});
