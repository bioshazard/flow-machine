import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  contentText, createFauxCore, fauxAssistantMessage as reply, fauxToolCall as call, getCurrentTools,
} from "@earendil-works/pi-ai";
import { snapshotArtifact } from "../../lib/artifacts.ts";
import { createPi } from "../../lib/index.ts";
import { piExecutor, toolDefinitions } from "../adapters/pi.ts";
import type { ArtifactGrant, Meter } from "../application/ports.ts";
import { schemas, type Slot } from "../domain/contracts.ts";
import { project, spec, tickets } from "./subscriptions.ts";

const use = (...tools: ReturnType<typeof call>[]) => reply(tools, { stopReason: "toolUse" });
const done = () => reply('{"kind":"candidate","text":"Ready"}');
const id = "bundle";
const grant = {
  id, ticket: "A", digest: "sha256:" + "a".repeat(64), files: 1, bytes: 2, root: "/private/source",
  read(): string { throw new Error(this.root); },
  async copy() { throw new Error(this.root); },
};
const other = { ...grant, ticket: "B", id: "unrelated", digest: "sha256:" + "b".repeat(64) };

function fixture(p: ReturnType<typeof project>, artifacts: ArtifactGrant[]) {
  const cwd = join(p.dir, "work");
  p.git("worktree", "add", "--quiet", "--detach", cwd, p.base);
  const provider = createFauxCore({ models: [{ id: "faux-1", reasoning: true }] });
  const requests: { tools: string; results: string[] }[] = [];
  const events: string[] = [];
  const activity: unknown[] = [];
  const hooks: Meter = {
    model() { return () => {}; }, turn() {},
    tool(name, _, display) { return (status, _, report) => {
      events.push(name + " " + status);
      activity.push({ display, report });
    }; },
  };
  const execute = piExecutor(p.repo, async () => createPi(provider.getModel(), (model, context, options) => {
    requests.push({
      tools: JSON.stringify(getCurrentTools(context.messages)),
      results: context.messages.flatMap(m => m.role === "toolResult" ? [contentText(m.content)] : []),
    });
    return provider.streamSimple(model, context, options);
  }), [], [], undefined, undefined, [], undefined, artifacts);
  const run = (ticket = tickets[0], dir = cwd, signal = new AbortController().signal) =>
    execute({ slot: "implement", spec, ticket, parent: p.base, approved: { revision: "one", build: true } },
      "Instructions", "selected", dir, signal, hooks);
  return { provider, requests, events, activity, cwd, run, [Symbol.dispose]: execute.close };
}

test("only the implementation registry pins artifact identities and never their storage", () => {
  for (const slot of Object.keys(schemas) as Slot[]) {
    const tools = toolDefinitions(slot, [], undefined, [], undefined, [grant, other]);
    if (slot !== "implement") {
      expect(tools).toEqual(toolDefinitions(slot));
      continue;
    }
    const extra = tools.slice(toolDefinitions(slot).length);
    expect(extra.map(t => t.name)).toEqual(["read_artifact", "copy_artifact"]);
    for (const { description } of extra) {
      for (const { id, digest, ticket } of [grant, other]) {
        expect(description).toContain(id);
        expect(description).toContain(digest);
        expect(description).toContain('"ticket":"' + ticket + '"');
      }
      expect(description).toContain("untrusted");
      expect(description).not.toContain(grant.root);
    }
    expect(extra[1].description).toContain("license");
  }
});

test("a worker inspects and copies only its pinned artifact into its isolated checkout", async () => {
  using p = project();
  const source = join(p.dir, "source");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "LICENSE"), "License");
  writeFileSync(join(source, "image.bin"), Buffer.from([0, 255]));
  const artifact = { id, ticket: "A", ...snapshotArtifact(source) };
  const grants = [artifact, other];
  using f = fixture(p, grants);
  grants.length = 0;
  artifact.ticket = "B";
  artifact.read = () => "changed";
  const destination = "vendor/bundle";
  f.provider.setResponses([
    use(call("read_artifact", { id }), call("read_artifact", { id, path: "LICENSE", offset: 2 }),
      call("read_artifact", { id: other.id }), call("copy_artifact", { id: other.id, destination }),
      call("copy_artifact", { id, destination }), call("copy_artifact", { id, destination })),
    done(), done(),
  ]);
  await expect(f.run(tickets[0], p.repo)).rejects.toThrow("isolated worktree");
  await f.run();
  expect(f.requests[0].tools).toContain(artifact.digest);
  expect(f.requests[0].tools).not.toContain(other.digest);
  expect(f.requests[0].tools).not.toContain(other.id);
  expect(f.requests[1].results.slice(0, 2)).toEqual(["LICENSE\nimage.bin", "cense"]);
  expect(f.activity[1]).toMatchObject({ display: { input: { id, path: "LICENSE", offset: 2 } }, report: "5 characters returned" });
  expect(f.activity[4]).toMatchObject({
    display: { input: { id, destination, files: 2 } }, report: "Copied the complete artifact.",
  });
  expect(JSON.stringify(f.activity)).not.toMatch(/unrelated|image.bin|cense/);
  expect(JSON.stringify(f.activity)).not.toContain(p.dir);
  expect(f.events).toEqual(["read_artifact completed", "read_artifact completed", "read_artifact failed",
    "copy_artifact failed", "copy_artifact completed", "copy_artifact failed"]);
  expect(readFileSync(join(f.cwd, destination, "LICENSE"), "utf8")).toBe("License");
  expect(readFileSync(join(f.cwd, destination, "image.bin"))).toEqual(Buffer.from([0, 255]));
  expect(existsSync(join(p.repo, destination))).toBe(false);
  expect(JSON.stringify(f.requests)).not.toContain(p.dir);
  await f.run({ ...tickets[0], id: "a" });
  expect(f.requests[2].tools).not.toContain("_artifact");
});

test("Git ignores and the project path policy apply before copy and errors hide host paths", async () => {
  using p = project();
  const attempts: string[] = [];
  using f = fixture(p, [{ ...grant, async copy(_, destination) {
    attempts.push(destination);
    throw new Error(grant.root);
  } }]);
  writeFileSync(join(f.cwd, ".gitignore"), "ignored/\nvendor/new/\n");
  const paths = ["ignored/child", "vendor/new", "../escape", ".git", "auth.json", "subscription.js", "available"];
  f.provider.setResponses([
    use(call("read_artifact", { id }), ...paths.map(destination => call("copy_artifact", { id, destination }))),
    done(),
  ]);
  await f.run();
  expect(attempts).toEqual(["available"]);
  expect(f.events).toEqual(["read_artifact failed", ...paths.map(() => "copy_artifact failed")]);
  expect(JSON.stringify(f.requests)).not.toContain(grant.root);
});

test("an ignored child rolls back just the newly copied directory", async () => {
  using p = project();
  const source = join(p.dir, "source");
  mkdirSync(join(source, "nested"), { recursive: true });
  writeFileSync(join(source, "LICENSE"), "License");
  writeFileSync(join(source, "nested", "data.bin"), "Ignored");
  using f = fixture(p, [{ id, ticket: "A", ...snapshotArtifact(source) }]);
  writeFileSync(join(f.cwd, ".gitignore"), "*.bin\n");
  mkdirSync(join(f.cwd, "vendor"));
  writeFileSync(join(f.cwd, "vendor", "keep"), "Existing");
  f.provider.setResponses([use(call("copy_artifact", { id, destination: "vendor/bundle" })), done()]);
  await f.run();
  expect(f.events).toEqual(["copy_artifact failed"]);
  expect(existsSync(join(f.cwd, "vendor", "bundle"))).toBe(false);
  expect(readFileSync(join(f.cwd, "vendor", "keep"), "utf8")).toBe("Existing");
});

test("cancellation reaches the copy and closes its meter", async () => {
  using p = project();
  const controller = new AbortController();
  let stopped = false;
  using f = fixture(p, [{ ...grant, async copy(_, __, signal) {
    controller.abort(new Error("Stopped"));
    stopped = signal.aborted;
    signal.throwIfAborted();
  } }]);
  f.provider.setResponses([use(call("copy_artifact", { id, destination: "vendor" }))]);
  await expect(f.run(tickets[0], f.cwd, controller.signal)).rejects.toThrow("Stopped");
  expect(stopped).toBe(true);
  expect(f.events).toEqual(["copy_artifact cancelled"]);
});
