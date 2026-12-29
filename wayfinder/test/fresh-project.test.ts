import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Prompt } from "../../lib/agent-session.ts";
import { backend } from "../adapters/acp.ts";
import { open } from "../compose.ts";
import { commandName } from "./command-name.ts";

const question = "Should the list survive a restart?";
const assignment = "Save the reading list to disk.";
const testing = [{ seam: "Reading list", catches: "Forgetting saved titles.", misses: "The terminal display." }];

function freshProject(route: "small" | "spec" | "prototype-logic" = "small") {
  const root = mkdtempSync(join(tmpdir(), "wayfinder-fresh-"));
  const cwd = join(root, "books");
  mkdirSync(cwd);
  const jobs: string[] = [];
  const provider = backend([{ id: "fixture", name: "Test", images: false }], options => open({
    ...options, dir: join(root, "state"), check: ["true"],
    async executor(job) {
      jobs.push(job.slot);
      if (job.slot === "spec") {
        expect(job.agreement).toBe(assignment);
        return { title: "Persistent reading list", body: assignment, testing };
      }
      if (job.slot === "logic") {
        expect(job.brief).toBe(assignment);
        return {
          title: "Save a title", question,
          states: ["Empty", "Saved"].map(name => ({ name, fields: [{ label: "List", value: name }] })),
          actions: ["Save"], transitions: [{ from: "Empty", action: "Save", to: "Saved", feedback: "Title saved" }],
          scenarios: [{ title: "Save", description: "Add the first title.", steps: ["Save"] }],
        };
      }
      if (job.slot !== "interview") throw new Error("Unexpected work " + job.slot);
      if (job.conversation.length === 1) return { kind: "question", text: question };
      return route === "small" ? { kind: route, text: assignment, testing } : { kind: route, text: assignment };
    },
  }));
  const signal = new AbortController().signal;
  let resume = false;
  // Reconnect after every prompt, including the one that creates .git.
  async function say(input: string, choose?: Prompt["choose"]) {
    const session = await provider.open({ cwd, id: "books", resume, signal, emit() {} });
    resume = true;
    let output = "";
    try {
      await session.prompt({ input, images: [], signal, choose, write(chunk) { output += chunk; } });
      return output;
    } finally { await session.close(); }
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  return { cwd, say, jobs, git, files: () => readdirSync(cwd),
    [Symbol.dispose]() { rmSync(root, { recursive: true, force: true }); } };
}

for (const route of ["spec", "prototype-logic"] as const) {
  test(`setup resumes the pending ${route} without repeating the interview`, async () => {
    using p = freshProject(route);
    await p.say("I want a reading list.");
    expect(await p.say("Yes.")).toContain("/resume");
    expect(p.jobs).toEqual(["interview", "interview"]);
    expect(p.files()).toEqual([]);
    const resumed = await p.say("/resume", async (_, options) =>
      options.some(o => o.value === "initialize") ? "initialize" : "discuss");
    const status = await p.say("/status");
    if (route === "spec") {
      expect(resumed).toContain("/status");
      expect(status).toContain("/tests ");
    } else {
      expect(resumed).toContain("logic-prototype.html");
      expect(status).toBe(resumed);
    }
    expect(p.jobs).toEqual(["interview", "interview", route === "spec" ? "spec" : "logic"]);
    expect(p.git("ls-tree", "HEAD")).toBe("");
  });
}

test("a fresh folder supports an interview, deferring Git setup and saving a plan without building", async () => {
  using p = freshProject();
  const forms: string[][] = [];
  const choose: Prompt["choose"] = async (message, options) => {
    const choices = options.map(o => o.value);
    forms.push(choices);
    if (choices.includes("initialize")) {
      expect(message).toMatch(/Git/i);
      expect(message).toMatch(/empty/i);
      expect(choices).toContain("later");
      expect(choices).not.toContain("build");
      expect(p.files()).toEqual([]);
      return forms.length === 1 ? "later" : "initialize";
    }
    expect(message).toContain(assignment);
    expect(message).toContain(p.git("rev-parse", "HEAD").slice(0, 10));
    expect(choices).toContain("plan");
    return "plan";
  };

  expect(await p.say("I want a reading list.", choose)).toContain(question);
  expect(forms).toEqual([]);
  expect(p.files()).toEqual([]);
  await p.say("Yes.", choose);
  expect(forms).toHaveLength(1);
  expect(await p.say("/status", choose)).toContain("/resume");
  expect(forms).toHaveLength(1);
  expect(p.files()).toEqual([]);

  await p.say("/resume", choose);
  expect(forms).toHaveLength(3);
  expect(forms[2]).toContain("build");
  const saved = await p.say("/status");
  expect(saved).toContain(assignment);
  expect(saved).toContain(p.git("rev-parse", "HEAD").slice(0, 10));
  expect(p.git("ls-tree", "HEAD")).toBe("");
  expect(p.git("rev-list", "--count", "HEAD")).toBe("1");
  expect(p.git("branch", "--list", "wayfinder/*")).toBe("");
  expect(p.files()).toEqual([".git"]);
  expect(p.jobs).toEqual(["interview", "interview"]);
});

test("without forms a repository with no commits needs its exact setup grant, distinct from build approval", async () => {
  using p = freshProject();
  p.git("init", "-q", "-b", "books");
  await p.say("I want a reading list.");
  const setup = await p.say("Yes.");
  const name = commandName(setup, "init");
  const command = "/init " + name;
  expect(setup).not.toContain("sha256:");
  expect(await p.say("/ids")).toMatch(/sha256:[a-f0-9]{64}/);
  expect(await p.say("/status")).toBe(setup);
  expect(await p.say("/build " + name)).toContain("No action taken");
  expect(setup).not.toContain("/build ");
  await p.say("/init sha256:" + "0".repeat(64));
  expect(p.git("rev-list", "--all", "--count")).toBe("0");
  const proposal = await p.say(command);
  expect(p.git("branch", "--show-current")).toBe("books");
  expect(proposal).toContain(assignment);
  expect(proposal).toContain(p.git("rev-parse", "HEAD").slice(0, 10));
  expect(proposal).toContain("/build ");
  expect(proposal).not.toContain("sha256:");
  expect(proposal).not.toContain(p.git("rev-parse", "HEAD"));
  expect(commandName(proposal, "build")).not.toBe(name);
  expect(await p.say("/build " + name)).toContain("No action taken");
  expect(await p.say(command)).toContain("No action taken");
  expect(await p.say("/status")).toContain(assignment);
  expect(p.git("branch", "--list", "wayfinder/*")).toBe("");
  expect(p.git("rev-list", "--all", "--count")).toBe("1");
  expect(p.jobs).toEqual(["interview", "interview"]);
});

test("existing files stay untouched until the owner supplies a first commit and resumes", async () => {
  using p = freshProject();
  writeFileSync(join(p.cwd, "README.md"), "My reading list.\n");
  await p.say("I want a reading list.");
  const guidance = await p.say("Yes.", async () => { throw new Error("Unexpected automatic setup offer."); });
  expect(guidance).toMatch(/commit/i);
  expect(guidance).toContain("/resume");
  expect(guidance).not.toContain("/init ");
  expect(p.files()).toEqual(["README.md"]);

  p.git("init", "-q", "-b", "main");
  p.git("add", "README.md");
  p.git("-c", "user.name=Owner", "-c", "user.email=owner@example.org", "-c", "commit.gpgSign=false", "commit", "-qm", "Start");
  const base = p.git("rev-parse", "HEAD");
  const proposal = await p.say("/resume");
  expect(proposal).toContain(assignment);
  expect(proposal).toContain(base.slice(0, 10));
  expect(proposal).not.toContain(base);
  expect(proposal).toContain("/build ");
  expect(p.git("rev-parse", "HEAD")).toBe(base);
  expect(p.git("show", "HEAD:README.md")).toBe("My reading list.");
  expect(p.jobs).toEqual(["interview", "interview"]);
});
