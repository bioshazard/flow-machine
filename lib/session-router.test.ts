import { expect, test } from "bun:test";
import { MissingSession, type Backend } from "./agent-session.ts";
import { routeSessions } from "./session-router.ts";

const options = {
  cwd: "/project", id: "existing", clientName: "test", resume: true,
  signal: new AbortController().signal, emit() {}, async authorizeCommand() { return false; },
};

test("changing the default affects new sessions only, preserving host grants and the project scope", async () => {
  const opens: Parameters<Backend["open"]>[0][] = [];
  function release(model: string): Backend {
    return {
      name: "example",
      async open(request) {
        opens.push(request);
        return {
          models: [], model, commands: [], history: [],
          async setModel() {}, async prompt() {}, abort() {}, close() {},
        };
      },
    };
  }
  const previous = release("first");
  let current = previous;
  const router = routeSessions("example", {
    async current() { return current; },
    pin(cwd, id) { return cwd === options.cwd && id === options.id ? "saved" : undefined; },
    async load(key) { return key === "saved" ? previous : undefined; },
  });
  const first = await router.open({ ...options, resume: false });
  current = release("second");
  const next = await router.open({ ...options, id: "next", resume: false });
  const resumed = await router.open(options);
  expect([first.model, next.model, resumed.model]).toEqual(["first", "second", "first"]);
  expect(opens[2]).toBe(options);
  await expect(router.open({ ...options, cwd: "/other" })).rejects.toBeInstanceOf(MissingSession);
  expect(opens).toHaveLength(3);
});

test("an unavailable, mismatched or cancelled release never falls back to the default", async () => {
  let opens = 0;
  const other: Backend = { name: "other", async open() { opens++; throw new Error("Unexpected open"); } };
  const cancel = new AbortController();
  let installed: Backend | undefined;
  const router = routeSessions("example", {
    async current() { throw new Error("Unexpected fallback"); },
    pin(_, id) { return id; },
    async load(key) {
      if (key === "cancel") cancel.abort(new Error("Stopped"));
      return installed;
    },
  });
  await expect(router.open(options)).rejects.toThrow("Reinstall");
  installed = other;
  await expect(router.open(options)).rejects.toThrow("different provider");
  await expect(router.open({ ...options, id: "cancel", signal: cancel.signal })).rejects.toThrow("Stopped");
  expect(opens).toBe(0);
});
