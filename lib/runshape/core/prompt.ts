import type { CatalogSkill, Harness } from "./types.ts";
import { fields, names, text } from "./validation.ts";

export const loadSkillTool = {
  name: "load_skill",
  description: "Read an available skill by name from this harness.",
  parameters: {
    type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false,
  },
} as const;

// Harnesses and prompt recipes share the catalog shape. Recipes pin each body by ID.
export function validateSkillCatalog({ skillCatalog: catalog, skills, tools }:
  Pick<Harness, "skills" | "skillCatalog"> & { tools: readonly { name: string }[] }) {
  if (catalog === undefined) return;
  if (!Array.isArray(catalog) || !catalog.length) throw new Error("Expected a nonempty skill catalog.");
  const bodies = new Set(skills);
  names(catalog.map(skill => {
    fields(skill, ["name", "description", "mode", "body"]);
    text(skill.name);
    if (skill.name.length > 64 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(skill.name)) {
      throw new Error("Invalid skill name.");
    }
    text(skill.description);
    text(skill.body);
    if (bodies.has(skill.body)) throw new Error("Duplicate skill body.");
    bodies.add(skill.body);
    if (skill.mode !== "available" && skill.mode !== "manual") throw new Error("Invalid skill mode.");
    return skill.name;
  }));
  if (catalog.some(s => s.mode === "available") && !tools.some(t => t.name === loadSkillTool.name)) {
    throw new Error("Available skills require the load_skill tool.");
  }
}

export function readSkill(h: Pick<Harness, "skillCatalog">, mode: CatalogSkill["mode"], name: string): string {
  const skill = h.skillCatalog?.find(s => s.name === name && s.mode === mode);
  if (!skill) throw new Error(`Unknown ${mode} skill: ${name}`);
  return skill.body;
}

// The host chooses a manual skill for this invocation and appends live context separately.
export function systemPrompt(h: Pick<Harness, "agents" | "skills" | "skillCatalog" | "instructions">, manualSkill?: string) {
  const layers = [...(h.agents ?? []), ...h.skills];
  const available = h.skillCatalog?.filter(s => s.mode === "available");
  if (available?.length) {
    const entries = available.map(({ name, description }) => ({ name, description }));
    layers.push("Use load_skill by name to read an available skill.\n" + JSON.stringify(entries));
  }
  if (manualSkill !== undefined) layers.push(readSkill(h, "manual", manualSkill));
  return [...layers, h.instructions].join("\n\n");
}
