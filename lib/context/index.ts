// The host supplies readers, never a command or credential for the model to run.
export type Hit = { ref: string; title: string };
export class AccessDenied extends Error {}
export interface Source {
  readonly id: string;
  readonly singleIssue?: Pick<Source, "description" | "read">;
  readonly description: string;
  search?(query: string, signal: AbortSignal): Promise<Hit[]>;
  read(ref: string, signal: AbortSignal): Promise<string>;
}

// Copy the methods and public scope before the caller can amend its grants.
export function snapshotSources(sources: readonly Source[]): readonly Source[] {
  return sources.map(s => Object.freeze({
    id: s.id, description: s.description, read: s.read.bind(s), ...(s.search && { search: s.search.bind(s) }),
    ...(s.singleIssue && { singleIssue: Object.freeze({
      description: s.singleIssue.description, read: s.singleIssue.read.bind(s.singleIssue),
    }) }),
  }));
}

export function catalog(sources: readonly Source[]) {
  const ids = new Set<string>();
  return sources.map(({ id, description, search }) => {
    if (!id.trim() || !description.trim() || ids.has(id)) throw new Error("Expected distinct, named context sources.");
    ids.add(id);
    return { id, description, searchable: !!search };
  });
}

export const defaultPassageSize = 2_000;
export const maxPassageSize = 12_000;

// Evidence is local to one invocation. Search hits alone never establish a fact.
export function lookup(sources: readonly Source[], signal: AbortSignal) {
  const reads = new Set<string>();
  // Keep offsets stable and share one fetch between parallel lookups on the same page.
  const pages = new Map<string, Promise<string>>();
  const grants = new Map(catalog(sources).map(({ id }, i) => [id, sources[i]]));
  function granted(id: string) {
    signal.throwIfAborted();
    const source = grants.get(id);
    if (!source) throw new Error("Unknown context source.");
    return source;
  }
  function page(id: string, ref: string) {
    const source = granted(id);
    const key = JSON.stringify([id, ref]);
    const cached = pages.get(key);
    if (cached) return cached;
    const pending = source.read(ref, signal).then(text => {
      if (!text.trim() || text.includes("\0") || /-----BEGIN .*PRIVATE KEY-----/.test(text)) throw new Error("Unavailable text.");
      return text;
    }).catch(error => { pages.delete(key); throw error; });
    pages.set(key, pending);
    return pending;
  }
  return {
    async search(id: string, query: string) {
      const source = granted(id);
      if (!source.search || query.length > 512) throw new Error("Search unavailable.");
      const results = await source.search(query, signal);
      signal.throwIfAborted();
      return results.filter(hit => hit.ref && hit.ref.length <= 2048).slice(0, 30)
        .map(({ ref, title }) => ({ ref, title: title.slice(0, 300) }));
    },
    async read(id: string, ref: string, { find, offset = 0, limit = defaultPassageSize }:
      { find?: string; offset?: number; limit?: number } = {}) {
      if (!ref.trim() || ref.length > 2048 || /[\x00-\x1f]/.test(ref)) throw new Error("Invalid source reference.");
      if (!Number.isSafeInteger(limit) || limit < defaultPassageSize || limit > maxPassageSize ||
          !Number.isSafeInteger(offset) || offset < 0 || find !== undefined && (!find.trim() || find.length > 160)) {
        throw new Error("Invalid passage selector.");
      }
      const text = await page(id, ref);
      signal.throwIfAborted();
      let start = offset;
      if (find) {
        const pattern = new RegExp(RegExp.escape(find), "giu");
        pattern.lastIndex = offset;
        const hit = pattern.exec(text);
        if (!hit) return "No matching passage. Try another term or omit find.";
        if (text.length > limit) start = Math.max(offset, hit.index - 400);
      }
      // Keep each UTF-16 surrogate pair in the same excerpt.
      if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
      let end = Math.min(start + limit, text.length);
      if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end--;
      const passage = text.slice(start, end);
      if (!passage.trim()) return "No text here. Try find or a different offset.";
      reads.add(ref);
      if (!start && end === text.length) return text;
      const next = end < text.length ? ", next offset " + end : ", end of source";
      return "[Excerpt at offset " + start + next + "]\n" + passage;
    },
    references: () => [...reads],
  };
}
