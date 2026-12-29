import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { digest } from "../core/index.ts";

// Fingerprint local TypeScript imports by relative path so a checkout can move.
// Prompt modules are supplied separately as versioned harness content.
export function sourceTree(root: string) {
  function sourceId(entry: string, prompts: readonly string[] = []) {
    const scan = new Bun.Transpiler({ loader: "ts" });
    const sources: Record<string, string> = {};
    function visit(path: string) {
      const key = relative(root, path);
      if (Object.hasOwn(sources, key) || prompts.includes(path)) return;
      const source = readFileSync(path, "utf8");
      sources[key] = digest(source);
      for (const { path: spec } of scan.scanImports(source)) {
        if (spec.startsWith(".")) visit(resolve(dirname(path), spec));
      }
    }
    visit(entry);
    return digest(sources);
  }

  function executable(entry: string, prompts: readonly string[]) {
    const lock = digest([Bun.version, readFileSync(resolve(root, "bun.lock"), "utf8")]);
    return { artifact: sourceId(entry, prompts), lock };
  }

  return { sourceId, executable };
}
