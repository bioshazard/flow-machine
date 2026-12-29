import { arr, lit, obj, oneOf, str, type Static } from "@earendil-works/pi-schema";

const brief = str({ minLength: 1 });
const text = str({ minLength: 1, maxLength: 500 });
export const activePrototype = obj({ kind: oneOf(["logic", "ui"]), brief, report: brief, artifact: text, commit: text });
export type ActivePrototype = Static<typeof activePrototype>;

export const inputs = {
  logic: obj({ slot: lit("logic"), brief }),
  ui: obj({ slot: lit("ui"), brief }),
};

export const schemas = {
  logic: obj({
    title: text, question: text,
    states: arr(obj({ name: text, fields: arr(obj({ label: text, value: text }), { minItems: 1 }) }), { minItems: 1 }),
    actions: arr(text, { minItems: 1 }),
    transitions: arr(obj({ from: text, action: text, to: text, feedback: text }), { minItems: 1 }),
    scenarios: arr(obj({ title: text, description: text, steps: arr(text, { minItems: 1 }) }), { minItems: 1 }),
  }),
  ui: obj({
    route: text, command: text,
    variants: arr(obj({ key: text, name: text }), { minItems: 2, maxItems: 5 }),
    files: arr(obj({ path: text, content: str({ minLength: 1, maxLength: 64_000 }) }), { minItems: 1, maxItems: 12 }),
  }),
};

export type Logic = Static<typeof schemas.logic>;
export type UI = Static<typeof schemas.ui>;

export function validateLogic(model: Logic) {
  const states = new Set(model.states.map(s => s.name));
  const actions = new Set(model.actions);
  const seen = new Set<string>();
  if (states.size !== model.states.length || actions.size !== model.actions.length ||
      model.scenarios.some(s => s.steps.some(step => !actions.has(step)))) {
    throw new Error("Use distinct states and actions, and existing actions for each walkthrough.");
  }
  for (const { from, action, to } of model.transitions) {
    const edge = JSON.stringify([from, action]);
    if (seen.has(edge) || !states.has(from) || !states.has(to) || !actions.has(action)) {
      throw new Error("Ambiguous or unknown prototype transition.");
    }
    seen.add(edge);
  }
}

export function validateUI(ui: UI) {
  if (!/^\/[a-zA-Z0-9_./-]*$/.test(ui.route) || ui.route.startsWith("//") ||
      ui.route.split("/").some(part => part === "." || part === "..") ||
      new Set(ui.files.map(f => f.path)).size !== ui.files.length ||
      ui.variants.some(({ key }, i) => key !== "ABCDE"[i]) ||
      !ui.files.some(file => file.content.includes("__PROTOTYPE__"))) {
    throw new Error("Expected a local page, consecutive variant keys from A, and a prototype marker.");
  }
}
