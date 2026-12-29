import { obj, oneOf, str, union, type Static } from "@earendil-works/pi-schema";

const identity = {
  kind: oneOf(["term", "adr"]), context: str(),
  title: str({ minLength: 1, maxLength: 160 }),
};
export const note = obj({ ...identity, body: str({ minLength: 1, maxLength: 4000 }) });
export const withdrawal = union([identity.title, obj(identity)]);
export type Note = Static<typeof note>;
export type Withdrawal = Static<typeof withdrawal>;

export function noteKey({ kind, context, title }: Omit<Note, "body">) {
  return JSON.stringify([kind, context, title.toLowerCase()]);
}

// A later answer can refine a proposal without losing decisions in other contexts.
export function mergeNotes(current: readonly Note[] = [], incoming: readonly Note[] = []): Note[] {
  const notes = new Map<string, Note>();
  for (const { kind, context, title, body } of [...current, ...incoming]) {
    if (context && context.split("/").some(part => !part || /^(?:\.{1,2}|\.git)$/i.test(part) || /[\\:\x00-\x1f]/.test(part))) {
      throw new Error("Expected a project-relative glossary context.");
    }
    const name = title.trim();
    const prose = body.trim().replaceAll("\r\n", "\n");
    if (!name || /[\r\n\0]/.test(name) || !prose || /[\r\0]/.test(prose)) {
      throw new Error("A domain note needs a single-line title and prose.");
    }
    if (kind === "term" && (name.includes("*") || /\n[ \t]*\n|^#{1,6} |^\*\*[^*]+\*\*:/m.test(prose))) {
      throw new Error("Propose one glossary definition per term.");
    }
    const entry = { kind, context, title: name, body: prose };
    notes.set(noteKey(entry), entry);
  }
  return [...notes.values()];
}
