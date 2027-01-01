import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { gitEnvironment } from "../../lib/subagents/adapters/git.ts";
import { assertUISource } from "../application/file-policy.ts";
import type { Invoke, Ports, Prototype } from "../application/ports.ts";
import { validateLogic, validateUI, type ActivePrototype, type Logic } from "../domain/prototypes.ts";

// Model output is data. Only this small, portable state machine and its controls run.
function html(model: Logic) {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Logic prototype</title>
<style>
body{max-width:44rem;margin:auto;padding:2rem 1rem;color:#172125;font:1rem/1.5 system-ui}
section{background:#f0f6f6;padding:1rem 1.5rem;border-radius:1rem}h2{margin-bottom:.5rem}
dl{display:grid;grid-template-columns:auto 1fr}dt{font-weight:bold}
button{cursor:pointer;font:inherit;background:white;color:#07665b;border:1px solid;border-radius:.5rem;padding:.45rem .8rem;margin:.2rem}
button[aria-pressed=true],#steps button:enabled{background:#07665b;color:white}button:disabled{opacity:.5;cursor:auto}
</style>
<main>Throwaway prototype<h1></h1><p id="question"></p>
<section aria-live="polite"><h2 id="state"></h2><dl></dl><p id="feedback"></p></section>
<h2>Try an action</h2><div id="actions"></div>
<h2>Walk through a scenario</h2><div id="tabs"></div><p id="description"></p><div id="steps"></div>
</main>
<script>
const model = ${JSON.stringify(model).replaceAll("<", "\\u003c")};
function transition(state, action) {
  const edge = model.transitions.find(t => t.from === state.name && t.action === action);
  return edge ? {state:model.states.find(s => s.name === edge.to), feedback:edge.feedback}
              : {state, feedback:"That action isn't available right now."};
}
</script>
<script>
const get = selector => document.querySelector(selector);
function add(parent, tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  get(parent).append(element);
  return element;
}
let current;
function show({state, feedback}) {
  current = state;
  get("#state").textContent = state.name;
  get("dl").replaceChildren();
  for (const field of state.fields) { add("dl","dt",field.label); add("dl","dd",field.value); }
  get("#feedback").textContent = feedback;
}
function start(index) {
  show({state:model.states[0],feedback:""});
  const scenario = model.scenarios[index];
  tabs.forEach((tab,i)=>tab.setAttribute("aria-pressed",i===index));
  get("#description").textContent = scenario.description;
  get("#steps").replaceChildren();
  scenario.steps.forEach((action,i)=>{
    const step = add("#steps","button",(i+1)+". "+action);
    step.disabled = i>0;
    step.onclick = () => {
      show(transition(current,action));
      step.disabled = true;
      if (step.nextElementSibling) step.nextElementSibling.disabled = false;
    };
  });
}
get("h1").textContent = model.title;
get("#question").textContent = model.question;
for (const action of model.actions) add("#actions","button",action).onclick = () => {
  show(transition(current,action));
  tabs.forEach(tab=>tab.setAttribute("aria-pressed",false));
  get("#steps").replaceChildren();
  get("#description").textContent = "Choose a scenario to reset and play through it.";
};
const tabs = model.scenarios.map((s,i)=>{
  const tab = add("#tabs","button",s.title);
  tab.onclick = () => start(i);
  return tab;
});
start(0);
</script></html>`;
}

type RecordFile = {
  id: string; commit: string;
  ui?: { route: string; keys: string[] };
};

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "commit.gpgsign=false", "-c", "user.name=Wayfinder", "-c", "user.email=prototype@localhost",
    ...args], { cwd, encoding: "utf8", timeout: 30_000, env: gitEnvironment(), stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

function sourceFile(root: string, path: string) {
  let parent = root;
  for (const part of path.split("/").slice(0, -1)) {
    parent = join(parent, part);
    if (!lstatSync(parent).isDirectory()) throw new Error("Invalid prototype directory.");
  }
  const target = join(root, path);
  const info = lstatSync(target, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Invalid prototype file.");
  return target;
}

// The host derives the file list from this checkout, never from the worker's reply.
function captureUI(cwd: string, id: string) {
  const status = git(cwd, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching");
  const rows = status.split("\0").filter(Boolean);
  if (!rows.length || rows.length > 12) throw new Error("Change 1 to 12 prototype source files.");
  let marked = false;
  const paths = rows.map(row => {
    if (!row.startsWith(" M ") && !row.startsWith("?? ")) throw new Error("Only add or edit prototype sources.");
    const path = row.slice(3);
    assertUISource(path);
    const file = sourceFile(cwd, path);
    if (lstatSync(file).size > 256_000) throw new Error("Prototype file is too large.");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
    if (!text.length || text.length > 64_000 || text.includes("\0")) throw new Error("Expected 1 to 64000 characters of source.");
    if (text.includes("__PROTOTYPE__")) {
      writeFileSync(file, text.replaceAll("__PROTOTYPE__", id));
      marked = true;
    }
    return path;
  });
  if (!marked) throw new Error("Missing prototype marker in the changed source.");
  return paths;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const demo = "logic-prototype.html";

function manifest(root: string, artifact: string, kind: Prototype["kind"]) {
  const key = /^sha256:([a-f0-9]{64})$/.exec(artifact)?.[1];
  if (!key) return;
  try {
    const path = join(root, key + ".json");
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 16_000) return;
    const body = readFileSync(path, "utf8");
    if (digest(body) !== key) return;
    const record: RecordFile = JSON.parse(body);
    if (!/^[a-f0-9-]{36}$/.test(record.id) || !!record.ui !== (kind === "ui")) return;
    if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record.commit)) return record;
  } catch { return; }
}

// The reviewed checkout can be edited or removed later. Resolve only regular
// blobs changed in this exact commit, never a model-supplied Git revision or path.
const exec = promisify(execFile);
export function prototypeReader(repo: string, dir: string) {
  return async ({ artifact, commit, kind }: ActivePrototype, path: string | undefined, signal: AbortSignal) => {
    signal.throwIfAborted();
    const record = manifest(dir, artifact, kind);
    if (!record || record.commit !== commit) throw new Error("Unavailable prototype.");
    async function read(...args: string[]) {
      return (await exec("git", ["--no-replace-objects", ...args], {
        cwd: repo, env: { ...gitEnvironment(), GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
        signal, timeout: 5_000, maxBuffer: 256_000,
      })).stdout;
    }
    const rows = (await read("diff-tree", "--no-commit-id", "--no-renames", "--no-abbrev", "-r", "-z", commit, "--")).split("\0");
    const files = new Map<string, string>();
    for (let i = 0; i + 1 < rows.length; i += 2) {
      const blob = /^:\d+ 100(?:644|755) [a-f0-9]+ ([a-f0-9]+) [AM]$/.exec(rows[i])?.[1];
      if (blob) files.set(rows[i + 1], blob);
    }
    if (path === undefined) return [...files.keys()].join("\n");
    const blob = files.get(path);
    if (!blob) throw new Error("Unavailable prototype file.");
    return read("cat-file", "blob", blob);
  };
}

function load(root: string, artifact: string, kind: Prototype["kind"]) {
  const record = manifest(root, artifact, kind);
  if (!record) return;
  try {
    const cwd = join(root, record.id);
    if (!lstatSync(cwd).isDirectory() || git(cwd, "rev-parse", "HEAD") !== record.commit ||
        git(cwd, "status", "--porcelain", "--untracked-files=all")) return;
    return { ...record, cwd };
  } catch { return; }
}

export function locate(dir: string, artifact: string, kind: Prototype["kind"]) {
  const record = load(resolve(dir), artifact, kind);
  if (record) return kind === "logic" ? join(record.cwd, demo) : record.cwd;
}

export function prototypes({ repo, dir, invoke, signal }: {
  repo: string; dir: string; invoke: Invoke; signal: AbortSignal;
}): Ports["prototype"] {
  const root = resolve(dir);

  return {
    async prepare(kind, brief) {
      signal.throwIfAborted();
      const base = realpathSync(repo);
      if (root === base || root.startsWith(base + sep)) throw new Error("Keep prototypes outside the project.");
      mkdirSync(root, { mode: 0o700, recursive: true });
      if (realpathSync(root).startsWith(base + sep) || realpathSync(root) === base) throw new Error("Unsafe prototype path.");
      const id = randomUUID();
      const cwd = join(root, id);
      const branch = "wayfinder-prototype/" + id;
      const head = git(repo, "rev-parse", "HEAD");
      git(repo, "worktree", "add", "--detach", cwd, head);
      try {
        let report: string;
        let instructions = "Source branch: `" + branch + "`";
        let ui: RecordFile["ui"];
        let paths: string[];
        if (kind === "logic") {
          const value = await invoke({ slot: "logic", brief });
          signal.throwIfAborted();
          validateLogic(value);
          writeFileSync(sourceFile(cwd, demo), html(value), { mode: 0o600 });
          paths = [demo];
          report = value.title + "\n\n" + value.question;
        } else {
          const value = await invoke({ slot: "ui", brief }, { cwd });
          signal.throwIfAborted();
          validateUI(value);
          if (git(cwd, "rev-parse", "HEAD") !== head || git(cwd, "branch", "--show-current")) {
            throw new Error("The prototype checkout changed.");
          }
          paths = captureUI(cwd, id);
          ui = { route: value.route, keys: value.variants.map(v => v.key) };
          report = value.variants.map(v => v.key + " — " + v.name).join("\n");
          instructions += "\n\nReview the source and this suggested command before running it in the private checkout.\n\n" +
            "    " + value.command.replace(/[\r\n]/g, " ") + "\n\nOpen `" + ui.route + "?variant=A` and use the arrows to compare.";
        }
        git(cwd, "--literal-pathspecs", "add", "--", ...paths);
        git(cwd, "commit", "-qm", "Throwaway " + kind + " prototype\n\n" + brief);
        const record: RecordFile = { id, commit: git(cwd, "rev-parse", "HEAD"), ui };
        const body = JSON.stringify(record);
        const key = digest(body);
        const path = join(root, key + ".json");
        writeFileSync(path, body, { mode: 0o600, flag: "wx" });
        try { git(cwd, "switch", "-c", branch); }
        catch (error) { rmSync(path); throw error; }
        return { artifact: "sha256:" + key, commit: record.commit, report, instructions };
      } catch (error) {
        git(repo, "worktree", "remove", "--force", cwd);
        throw error;
      }
    },
    locate: (artifact, kind) => locate(dir, artifact, kind),
    async verify(artifact, origin) {
      const record = load(root, artifact, "ui");
      if (!record?.ui) throw new Error("Missing or changed UI prototype.");
      await verifyUI(origin, record.id, record.ui, signal);
      if (!load(root, artifact, "ui")) throw new Error("Prototype changed during verification.");
    },
  };
}

// Ubuntu can grant the installed Chrome package a sandbox profile that a
// standalone Chromium binary lacks. Always require the sandbox for local apps.
export function browserExecutable() {
  return Bun.which("google-chrome") ?? Bun.which("chromium") ?? undefined;
}

// The user starts their own app. Resolve only local navigation and never follow
// redirects to another service, even when the app requests them as subresources.
async function verifyUI(origin: string, id: string, { route, keys }: NonNullable<RecordFile["ui"]>, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}\/?$/.test(origin)) {
    throw new Error("Use a local HTTP origin with a port, e.g. http://localhost:3000.");
  }
  const base = new URL(origin).origin;
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    chromiumSandbox: true,
    executablePath: browserExecutable(),
  });
  const stop = () => { void browser.close(); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({ serviceWorkers: "block" });
    context.setDefaultTimeout(4_000);
    await context.routeWebSocket("**/*", socket => socket.close());
    await context.route("**/*", async request => {
      const resource = request.request();
      if (resource.method() !== "GET" || new URL(resource.url()).origin !== base) return request.abort();
      try {
        const response = await request.fetch({ maxRedirects: 0 });
        if (response.status() >= 300 && response.status() < 400) return request.abort();
        await request.fulfill({ response });
      } catch { await request.abort().catch(() => {}); }
    });
    const page = await context.newPage();
    const bar = page.locator('[data-prototype="' + id + '"]');
    const url = (key: string) => base + route + "?variant=" + key;
    async function check(key: string) {
      await page.waitForURL(url(key));
      await page.locator('[data-prototype="' + id + '"][data-variant="' + key + '"]').waitFor();
    }
    for (const key of keys) {
      const response = await page.goto(url(key), { waitUntil: "domcontentloaded" });
      if (!response?.ok()) throw new Error("Could not open variant " + key + ".");
      await check(key);
    }
    const last = keys.at(-1)!;
    await bar.getByRole("button", { name: "Next variant", exact: true }).click();
    await check("A");
    await page.keyboard.press("ArrowLeft");
    await check(last);
    await page.keyboard.press("ArrowRight");
    await check("A");
    await bar.getByRole("button", { name: "Previous variant", exact: true }).click();
    await check(last);
  } finally {
    signal.removeEventListener("abort", stop);
    await browser.close();
    signal.throwIfAborted();
  }
}
