import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createFauxCore, fauxAssistantMessage as reply, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { createPi } from "../../lib/index.ts";
import { personalContext } from "../application/personal.ts";
import { loadPersonalSkills } from "./personal.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "personal skills "));
  const config = join(root, "skills.json");
  const skills = join(root, "global");
  const runs = join(root, "runs");
  const provider = createFauxCore({ models: [{ id: "faux", reasoning: true }] });
  const calls: { system: string; tools: string[]; input: string }[] = [];
  const host = {
    config, skills, storage: () => runs,
    target: (model: string) => ({ model, reasoning: "medium" as const }),
    async connect(model: string) {
      expect(model).toBe("faux");
      return createPi(provider.getModel(), (m, context, options) => {
        const { messages } = context;
        calls.push({ system: getCurrentSystemPrompt(messages), tools: getCurrentTools(messages).map(t => t.name),
          input: JSON.stringify(messages.filter(m => m.role === "user")) });
        return provider.streamSimple(m, context, options);
      });
    },
    async preview(args: string, { directory }: { directory: string }) { return join(directory, args); },
  };
  function install(name: string) {
    mkdirSync(join(skills, name), { recursive: true });
    const body = "---\nname: " + name + "\ndescription: Help me\ndisable-model-invocation: true\n---\nOnly " + name;
    writeFileSync(join(skills, name, "SKILL.md"), body);
    return body;
  }
  const snapshot = personalContext({ phase: "question", integrated: [], message: "When should access expire?",
    conversation: [{ role: "user", text: "Cancel my subscription" }], testingId: "private-id" });
  const request = { snapshot, signal: new AbortController().signal, model: "faux", cwd: root, args: "compare" };
  return { config, runs, host, install, provider, calls, request, [Symbol.dispose]() { rmSync(root, { recursive: true, force: true }); } };
}

test("only configured host skills are advertised and a preview uses its own helper without a model", async () => {
  using f = fixture();
  f.install("frp-preview");
  f.install("other");
  expect(loadPersonalSkills(f.host)).toEqual([]);
  writeFileSync(f.config, "{");
  expect(loadPersonalSkills(f.host)).toEqual([]);
  writeFileSync(f.config, JSON.stringify({ "../other": "visual", other: "preview", missing: "text", "frp-preview": "preview" }));
  const skills = loadPersonalSkills(f.host);
  expect(skills.map(s => s.name)).toEqual(["frp-preview"]);
  expect(await skills[0].run({ ...f.request, args: "list" })).toBe(join(f.host.skills, "frp-preview/list"));
  expect(f.calls).toEqual([]);
});

test("one manual Pi run sees just its own instructions and projected topic, then links one private diagram", async () => {
  using f = fixture();
  const body = f.install("show-me");
  f.install("explain");
  writeFileSync(f.config, JSON.stringify({ "show-me": "visual", explain: "text" }));
  const [show, explain] = loadPersonalSkills(f.host);
  f.provider.setResponses([
    reply(fauxToolCall("write_html", { html: "<h1>Timeline</h1>" }), { stopReason: "toolUse" }),
    reply(JSON.stringify({ text: "Compare the dates." })), reply(JSON.stringify({ text: "At renewal." })),
  ]);
  const result = await show.run(f.request);
  const run = join(f.runs, readdirSync(f.runs)[0]);
  const diagram = join(run, "diagram.html");
  expect(result).toContain(pathToFileURL(diagram).href);
  expect(statSync(diagram).mode & 0o777).toBe(0o600);
  expect(readFileSync(diagram, "utf8")).toContain("default-src 'none'");
  expect(readFileSync(diagram, "utf8")).toContain("<h1>Timeline</h1>");
  expect(readFileSync(join(run, "SKILL.md"), "utf8")).toBe(body);
  expect(f.calls[0].tools).toEqual(["write_html"]);
  expect(f.calls[0].system).toContain(body);
  expect(f.calls[0].system).not.toContain("Only explain");
  expect(f.calls[0].input).toContain("When should access expire?");
  expect(f.calls[0].input).not.toContain("private-id");
  expect(await explain.run(f.request)).toBe("At renewal.");
  expect(f.calls.at(-1)?.tools).toEqual([]);
  expect(f.calls.at(-1)?.system).not.toContain("show-me");
  expect(f.calls.at(-1)?.input).not.toContain("Timeline");
});
