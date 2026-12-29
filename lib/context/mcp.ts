import type { Hit, Source } from "./index.ts";

// Bind a connected MCP client's readResource, scoped to explicitly offered text resources.
export function resources(id: string, allowed: readonly Hit[],
  readResource: (params: { uri: string }, options: { signal: AbortSignal }) =>
    Promise<{ contents: readonly { uri: string; text?: unknown }[] }>): Source {
  const entries = allowed.map(({ ref, title }) => ({ ref, title }));
  return {
    id, description: "Approved MCP resources. Search by title or list with an empty query. " + JSON.stringify(entries),
    async search(query) {
      return entries.filter(hit => hit.title.toLowerCase().includes(query.toLowerCase()));
    },
    async read(ref, signal) {
      if (!entries.some(hit => hit.ref === ref)) throw new Error("Resource outside grant.");
      const { contents } = await readResource({ uri: ref }, { signal });
      return contents.filter(item => item.uri === ref && typeof item.text === "string").map(item => item.text).join("\n");
    },
  };
}
