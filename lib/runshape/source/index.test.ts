import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sourceTree } from "./index.ts";

test("local imports, prompt text and the dependency lock change independently", () => {
  const root = mkdtempSync(join(tmpdir(), "source-"));
  const file = (name: string) => join(root, name);
  const { executable, sourceId } = sourceTree(root);
  const build = () => executable(file("app.ts"), [file("prompt.ts")]);
  try {
    writeFileSync(file("bun.lock"), "v1");
    writeFileSync(file("app.ts"), 'import "./prompt.ts"; import("./pi.ts");');
    writeFileSync(file("prompt.ts"), 'export default "first";');
    writeFileSync(file("pi.ts"), 'export * from "./gate.ts";');
    writeFileSync(file("gate.ts"), "export const allow = true;");
    const first = build();
    const gate = sourceId(file("gate.ts"));
    writeFileSync(file("prompt.ts"), 'export default "second";');
    expect(build()).toEqual(first);
    writeFileSync(file("bun.lock"), "v2");
    expect(build().lock).not.toBe(first.lock);
    expect(build().artifact).toBe(first.artifact);
    writeFileSync(file("gate.ts"), "export const allow = false;");
    expect(sourceId(file("gate.ts"))).not.toBe(gate);
    expect(build().artifact).not.toBe(first.artifact);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
