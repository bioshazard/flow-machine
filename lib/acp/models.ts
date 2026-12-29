import type { Model } from "../agent-session.ts";
import type { Connection } from "./sessions.ts";

export function configOptions({ model, app: { models, effort } }: Connection) {
  return [{
    configId: "model", category: "model", name: "Model", type: "select" as const,
    currentValue: model.id, options: modelOptions(models),
  }, ...effort ? [{
    configId: "effort", category: "thought_level", name: "Effort", type: "select" as const,
    currentValue: effort.current, options: effort.options.map(({ id, ...option }) => ({ value: id, ...option })),
  }] : []];
}

const versions = new Intl.Collator("en", { numeric: true });

// ACP has no release date. Compare versions only within a provider and
// model family, keeping other entries in their slots and variants stable.
export function modelOptions(models: readonly Model[]) {
  const families = new Map<string, { index: number; version: string }[]>();
  const options = models.map(({ id, name }, index) => {
    const match = /^((?:.*\/)?[^/]+?-)(\d+(?:\.\d+)*)(?:-|$)/.exec(id);
    if (match) {
      const [, family, version] = match;
      const group = families.get(family) ?? [];
      group.push({ index, version });
      families.set(family, group);
    }
    return { value: id, name };
  });
  for (const group of families.values()) {
    const sorted = group.toSorted((a, b) => versions.compare(b.version, a.version)).map(({ index }) => options[index]);
    group.forEach(({ index }, i) => { options[index] = sorted[i]; });
  }
  return options;
}
