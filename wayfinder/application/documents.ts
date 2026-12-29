import { mergeNotes, noteKey, type Note, type Withdrawal } from "../domain/documents.ts";
import type { Ports, State } from "./ports.ts";
import { runStep } from "./step.ts";

// Reopening a decision withdraws the notes that depended on its answer.
export function notesFor(s: State) {
  return mergeNotes(s.notes, s.map?.decisions.flatMap(d => d.notes ?? []));
}

// Resolve the entire request against the same snapshot, including protected notes.
export function withdrawNotes(s: State, selectors: readonly Withdrawal[] = []) {
  if (!selectors.length) return {};
  if (s.source?.context?.notes) return { problem: "Source notes are for reference only. Revisit the original plan to change them." };
  const current = notesFor(s);
  const removed = new Set<string>();
  for (const selector of selectors) {
    const title = typeof selector === "string" ? selector : selector.title;
    const matches = current.filter(n => n.title.toLowerCase() === title.toLowerCase() &&
      (typeof selector === "string" || n.kind === selector.kind && n.context === selector.context));
    if (matches.length !== 1 || matches[0].title !== title) {
      return { problem: "I couldn't identify a single note called “" + title + "”. Check /docs and tell me which glossary entry or ADR you mean and where it belongs." };
    }
    const key = noteKey(matches[0]);
    if (s.map?.decisions.some(d => d.notes?.some(n => noteKey(n) === key))) {
      return { problem: "“" + title + "” belongs to a saved decision. Revisit that decision to change the note." };
    }
    removed.add(key);
  }
  return { notes: s.notes?.filter(n => !removed.has(noteKey(n))) };
}

export function noteContext(s: State) {
  // Borrowed terms are evidence only. Only notesFor(s) can authorize document edits.
  const approvedNotes = s.source?.context?.notes ?? notesFor(s);
  return approvedNotes.length ? { approvedNotes } : {};
}

export function showNotes(notes: Note[]) {
  return notes.map(({ kind, title, body, context }) =>
    "### " + (kind === "term" ? "Glossary" : "ADR") + " · " + title +
    (context ? " (`" + context + "`)" : "") + "\n\n" + body).join("\n\n");
}

// Reuse the same checked candidate and recoverable Git advance as code.
// A repeated definition may already be present in the approved base.
export async function prepareDocuments(ports: Ports, s: State): Promise<State> {
  const parent = s.base!;
  if (s.head || await ports.git.head()) throw new Error("Integration branch changed before recording decisions.");
  const candidate = await runStep(ports, "document", () =>
    ports.git.prepare(parent, "Record agreed terminology and decisions", cwd => ports.documents(cwd, notesFor(s)), ports.signal),
    "Recording the agreed terminology and decisions");
  return candidate === parent ? { ...s, documentation: parent }
    : { ...s, intent: { documentation: true, parent, candidate } };
}
