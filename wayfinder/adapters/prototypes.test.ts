import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import type { Invoke, Job } from "../application/ports.ts";
import { validateLogic, validateUI, type Logic, type UI } from "../domain/prototypes.ts";
import { assertUISource } from "../application/file-policy.ts";
import { browserExecutable, locate, prototypeReader, prototypes } from "./prototypes.ts";

let dir: string, repo: string;
const chrome = browserExecutable() ?? chromium.executablePath();
const inBrowser = test.skipIf(!existsSync(chrome));

const logic: Logic = {
  title: "Undo", question: "Can you undo a sent email?</script><script>alert('no')</script>",
  states: [
    { name: "Draft", fields: [{ label: "Can edit", value: "Yes" }] },
    { name: "Sent", fields: [{ label: "Can edit", value: "No" }] },
  ],
  actions: ["Send", "Undo"],
  transitions: [{ from: "Draft", action: "Send", to: "Sent", feedback: "Message sent" }],
  scenarios: [{ title: "Try undo", description: "Watch the message status.", steps: ["Send", "Undo"] }],
};

const ui: UI = {
  route: "/inbox", command: "touch SHOULD_NOT_RUN",
  variants: [{ key: "A", name: "List" }, { key: "B", name: "Grid" }],
};
const pageSource = `<div data-prototype="__PROTOTYPE__">
<button aria-label="Previous variant">Back</button>
<span></span><button aria-label="Next variant">Next</button></div>
<script>
const bar = document.querySelector("div");
function render(key) {
  bar.dataset.variant = key;
  document.querySelector("span").textContent = key;
  history.replaceState(null, "", "?variant=" + key);
}
function change() { render(bar.dataset.variant === "A" ? "B" : "A"); }
render(new URL(location).searchParams.get("variant"));
document.querySelectorAll("button").forEach(button => button.onclick = change);
onkeydown = e => { if (e.key.startsWith("Arrow")) change(); };
</script>`;

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "try demo-"));
  repo = join(dir, "project");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "index.html"), "Base");
  symlinkSync(dir, join(repo, "redirect"));
  git("add", ".");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
  writeFileSync(join(repo, "index.html"), "Unsaved");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function host(value: Logic | UI, edit = (cwd: string) => writeFileSync(join(cwd, "index.html"), pageSource),
  signal = new AbortController().signal) {
  return prototypes({ repo, dir, signal, invoke: (async (job: Job, options) => {
    expect(job).toEqual({ slot: "states" in value ? "logic" : "ui", brief: "Compare options" });
    if (job.slot === "ui") edit(options!.cwd!);
    else expect(options?.cwd).toBeUndefined();
    return value;
  }) as Invoke });
}

test("logic demos are inert data on disposable branches, with stable links until modified", async () => {
  const port = host(logic);
  const head = git("rev-parse", "HEAD");
  const hook = join(repo, ".git/hooks/post-checkout");
  writeFileSync(hook, "#!/bin/sh\ntouch '" + dir + "/hook-ran'", { mode: 0o700 });
  const { artifact, report, instructions } = await port.prepare("logic", "Compare options");
  const path = locate(dir, artifact, "logic")!;
  expect(instructions).toContain("wayfinder-prototype/");
  expect(report).not.toContain("wayfinder-prototype/");
  expect(readFileSync(path, "utf8")).not.toContain("</script><script>alert");
  expect(port.locate(artifact, "ui")).toBeUndefined();
  expect(git("branch", "--show-current")).toBe("main");
  expect(git("rev-parse", "main")).toBe(head);
  const branch = git("branch", "--format=%(refname:short)", "--list", "wayfinder-prototype/*");
  expect(git("rev-parse", branch + "^")).toBe(head);
  expect(existsSync(join(dir, "hook-ran"))).toBe(false);
  expect(readFileSync(join(repo, "index.html"), "utf8")).toBe("Unsaved");
  writeFileSync(path, "Changed");
  expect(port.locate(artifact, "logic")).toBeUndefined();
});

test("evidence stays pinned across checkout edits and Git replacements, and requires the original manifest", async () => {
  const port = host(logic);
  const brief = "Compare options";
  const { artifact, commit, report } = await port.prepare("logic", brief);
  const grant = { artifact, commit, report, kind: "logic", brief, verdict: "Keep undo." } as const;
  const read = prototypeReader(repo, dir);
  const signal = new AbortController().signal;
  const file = "logic-prototype.html";
  const path = port.locate(artifact, "logic")!;
  const original = readFileSync(path, "utf8");
  writeFileSync(path, "Unreviewed");
  git("replace", commit, "main");
  expect(await read(grant, undefined, signal)).toBe(file);
  expect(await read(grant, file, signal)).toBe(original);
  await expect(read(grant, "index.html", signal)).rejects.toThrow();
  await expect(read({ ...grant, commit: git("rev-parse", "main") }, file, signal)).rejects.toThrow();
  await expect(read({ ...grant, kind: "ui" }, file, signal)).rejects.toThrow();
  await expect(read(grant, file, AbortSignal.abort())).rejects.toThrow();
  writeFileSync(join(dir, artifact.slice(7) + ".json"), "{}");
  await expect(read(grant, file, signal)).rejects.toThrow();
});

test("reject ambiguous models and unsafe UI routes and paths", () => {
  expect(() => validateLogic({ ...logic, transitions: [...logic.transitions, ...logic.transitions] })).toThrow();
  expect(() => validateLogic({ ...logic, actions: ["Send"] })).toThrow();
  expect(() => validateUI({ ...ui, route: "//example.org" })).toThrow();
  for (const path of ["../outside.html", ".git/config", "vite.config.js", "node_modules/demo.ts", "/foo.ts"]) {
    expect(() => assertUISource(path)).toThrow();
  }
});

test("capture the worker's edits and new files from the detached UI checkout", async () => {
  const port = host(ui, cwd => {
    expect(cwd).not.toBe(repo);
    expect(git("-C", cwd, "branch", "--show-current")).toBe("");
    expect(readFileSync(join(cwd, "index.html"), "utf8")).toBe("Base");
    writeFileSync(join(cwd, "index.html"), pageSource);
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src/my theme.css"), "div { color: green }");
  });
  const { artifact, commit } = await port.prepare("ui", "Compare options");
  const cwd = port.locate(artifact, "ui")!;
  expect(git("show", commit + ":index.html")).toBe(pageSource.replace("__PROTOTYPE__", basename(cwd)));
  expect(git("show", commit + ":src/my theme.css")).toBe("div { color: green }");
  expect(existsSync(join(cwd, "SHOULD_NOT_RUN"))).toBe(false);
  expect(readFileSync(join(repo, "index.html"), "utf8")).toBe("Unsaved");
});

test("reject missing or invalid UI edits and remove failed and cancelled checkouts", async () => {
  const stop = new AbortController();
  const attempt = (edit: (cwd: string) => void) => host(ui, edit, stop.signal).prepare("ui", "Compare options");
  await expect(attempt(() => {})).rejects.toThrow("Change 1 to 12");
  await expect(attempt(cwd => writeFileSync(join(cwd, "index.html"), "No switcher"))).rejects.toThrow("marker");
  await expect(attempt(cwd => writeFileSync(join(cwd, "vite.config.js"), pageSource))).rejects.toThrow("source path");
  await expect(attempt(cwd => writeFileSync(join(cwd, "app.js"), pageSource.repeat(100)))).rejects.toThrow("64000");
  await expect(attempt(cwd => symlinkSync("index.html", join(cwd, "other.html")))).rejects.toThrow("prototype file");
  await expect(attempt(cwd => rmSync(join(cwd, "index.html")))).rejects.toThrow("Only add or edit");
  await expect(attempt(cwd => {
    writeFileSync(join(cwd, "index.html"), pageSource);
    throw new Error("Invalid metadata");
  })).rejects.toThrow("Invalid metadata");
  await expect(attempt(cwd => {
    writeFileSync(join(cwd, "index.html"), pageSource);
    stop.abort(new Error("Stopped"));
  })).rejects.toThrow("Stopped");
  expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  expect(git("branch", "--list", "wayfinder-prototype/*")).toBe("");
  expect(readFileSync(join(repo, "index.html"), "utf8")).toBe("Unsaved");
});

inBrowser("the offline demo supports free play, rejection, and repeatable walkthroughs", async () => {
  const port = host(logic);
  const { artifact } = await port.prepare("logic", "Compare options");
  const browser = await chromium.launch({ executablePath: chrome });
  try {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(port.locate(artifact, "logic")!).href);
    await page.getByText("Send", { exact: true }).click();
    expect(await page.locator("dd").textContent()).toBe("No");
    await page.getByText("Try undo").click();
    expect(await page.locator("dd").textContent()).toBe("Yes");
    await page.getByText("1. Send").click();
    await page.getByText("2. Undo").click();
    expect(await page.locator("#feedback").textContent()).toContain("isn't available");
  } finally { await browser.close(); }
}, 20_000);

inBrowser("verify a locally served checkout, without launching its suggested command", async () => {
  const port = host(ui);
  const { artifact, report, instructions } = await port.prepare("ui", "Compare options");
  expect(instructions).toContain(ui.command);
  expect(report).not.toContain(ui.command);
  const cwd = port.locate(artifact, "ui")!;
  expect(existsSync(join(cwd, "SHOULD_NOT_RUN"))).toBe(false);
  expect(readFileSync(join(repo, "index.html"), "utf8")).toBe("Unsaved");
  await expect(port.verify(artifact, "http://localhost:1@example.org:4000")).rejects.toThrow("local HTTP");
  let escaped = false;
  const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch() { escaped = true; return new Response("no"); } });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) {
    if (new URL(request.url).pathname === "/redirect") return Response.redirect(other.url.href);
    return new Response(readFileSync(join(cwd, "index.html"), "utf8") +
      '<img src="/redirect"><img src="' + other.url.href + '">', { headers: { "content-type": "text/html" } });
  } });
  try { await port.verify(artifact, server.url.origin); }
  finally { server.stop(true); other.stop(true); }
  expect(escaped).toBe(false);
  writeFileSync(join(cwd, "index.html"), "Changed");
  await expect(port.verify(artifact, server.url.origin)).rejects.toThrow("changed");
}, 20_000);
