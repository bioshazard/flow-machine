import { expect, test } from "bun:test";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { zaiProvider } from "@earendil-works/pi-ai/providers/zai";
import { codexModelSizes, createPi, workflowProfile } from "./index.ts";

test("workflow presets use available Pi models and supported effort levels", () => {
  expect(workflowProfile()).toEqual(workflowProfile("codex"));
  const catalog = [...openaiCodexProvider().getModels(), ...zaiProvider().getModels()];
  for (const name of ["codex", "zai"]) {
    for (const { model, reasoning } of Object.values(workflowProfile(name))) {
      const entry = catalog.find(m => (m.provider === "zai" ? "zai/" + m.id : m.id) === model);
      expect(entry).toBeDefined();
      expect(getSupportedThinkingLevels(entry!)).toContain(reasoning);
    }
  }
  expect(() => workflowProfile("unknown")).toThrow("Expected codex or zai");
});

test("each override gets the selected provider's effort without changing the preset", () => {
  expect(workflowProfile("zai", { medium: codexModelSizes.medium })).toEqual({
    large: { model: "zai/glm-5.4", reasoning: "high" },
    medium: { model: codexModelSizes.medium, reasoning: "medium" },
    small: { model: "zai/glm-5.3-flash", reasoning: "high" },
  });
  expect(workflowProfile("zai").medium).toEqual({ model: "zai/glm-5.3", reasoning: "high" });
  expect(workflowProfile("codex", { large: "zai/glm-5.4" }).large.reasoning).toBe("high");
});

test("a pinned effort cannot silently change to the provider's next available level", async () => {
  const model = zaiProvider().getModels().find(m => m.id === "glm-5.4")!;
  const pi = createPi(model, () => { throw new Error("Unexpected provider request"); });
  await expect(pi.structured({
    signal: new AbortController().signal, systemPrompt: "Answer.", input: "Question", schema: {},
    reasoning: "xhigh",
  })).rejects.toThrow("does not support xhigh");
});
