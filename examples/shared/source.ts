import { resolve } from "node:path";
import { digest } from "../../lib/runshape/core/index.ts";
import { sourceTree } from "../../lib/runshape/source/index.ts";

const { sourceId, executable } = sourceTree(resolve(import.meta.dir, "../.."));
export { executable };

export function contract(input: object, output: object, gate: string) {
  return { input: digest(input), output: digest(output), result: digest(output), gate: sourceId(gate) };
}
