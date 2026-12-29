import { canonical, digest } from "./digest.ts";
import type { Evidence, LabelChange, LabelRejection, Registry, Storage } from "./types.ts";
import { fields, text } from "./validation.ts";

const policy = { id: "local/v2", scope: "terminal_process", maxAgeMs: 86_400_000 };
const policyId = digest(policy);

function validate(evidence: Evidence | undefined, target: string, at: number): asserts evidence is Evidence {
  if (!evidence) throw new Error("Label change requires evaluation evidence.");
  canonical(evidence);
  fields(evidence, ["composition", "evaluator", "decision", "reference", "scope", "evaluatedAt"]);
  text(evidence.evaluator);
  text(evidence.reference);
  if (evidence.composition !== target || !["accept", "reject"].includes(evidence.decision)) {
    throw new Error("Expected evaluation evidence for the exact composition.");
  }
  const age = at - evidence.evaluatedAt;
  if (evidence.scope !== policy.scope || !Number.isSafeInteger(evidence.evaluatedAt) || age < 0 || age > policy.maxAgeMs) {
    throw new Error("Expected fresh terminal process evidence.");
  }
}

type Event = LabelChange | LabelRejection;

export function labels(store: Storage, load: Registry["load"]): Pick<Registry, "label" | "history" | "audit" | "move" | "rollback"> {
  function history(name: string): LabelChange[] {
    return store.read("label:" + name).map(s => JSON.parse(s));
  }

  // Keep the applied log readable by older checkouts. A rejection belongs
  // after the move at its revision and never increments the revision.
  function audit(name: string): Event[] {
    const rejected = store.read("rejection:" + name).map(s => JSON.parse(s) as LabelRejection);
    return [...history(name), ...rejected].sort((a, b) => a.revision - b.revision);
  }

  function change(action: "move" | "rollback", name: string, revision: number, composition: string,
    actor: string, reason: string, evidence?: Evidence): LabelChange {
    [name, composition, actor, reason].forEach(text);
    const result = store.atomic((): Event => {
      const events = audit(name);
      const current = events.findLast(e => e.decision !== "rejection");
      if ((current?.revision ?? 0) !== revision) throw new Error("Stale label revision.");
      load(composition);
      if (current?.composition === composition) throw new Error("Label already selects this composition.");
      const at = Date.now();
      const record = { actor, reason, policy: policyId, at, composition };
      let entry: Event;
      if (!current) {
        if (action !== "move" || evidence !== undefined) throw new Error("Bootstrap requires a move without evidence.");
        entry = { ...record, revision: 1, decision: "bootstrap" };
      } else {
        const rollback = action === "rollback";
        validate(evidence, rollback ? current.composition : composition, at);
        const { evaluator, reference, evaluatedAt } = evidence;
        if (events.some(e => e.evidence?.composition === evidence.composition &&
            e.evidence.evaluator === evaluator && e.evidence.reference === reference)) {
          throw new Error("Evaluation evidence already used on this label.");
        }
        const details = { ...record, previous: current.composition, evidence };
        if (rollback) {
          const last = events.findLast(e => e.composition === composition ||
            (e.decision === "rollback" && e.previous === composition));
          if (!last || last.composition !== composition || last.decision === "rejection") {
            throw new Error("Rollback requires a previously selected target without a subsequent rejection.");
          }
          if (evidence.decision !== "reject" || evaluatedAt < current.at) {
            throw new Error("Rollback requires fresh rejection evidence from the current deployment.");
          }
          entry = { ...details, revision: revision + 1, decision: "rollback" };
        } else if (evidence.decision === "reject") {
          entry = { ...details, revision, decision: "rejection" };
        } else {
          // Reports can arrive out of order. Rollback evidence names the failed release.
          if (events.some(e => e.evidence?.composition === composition &&
              e.evidence.decision === "reject" && evaluatedAt <= e.evidence.evaluatedAt)) {
            throw new Error("Promotion requires passing evidence newer than the rejection.");
          }
          entry = { ...details, revision: revision + 1, decision: "promotion" };
        }
      }
      store.append((entry.decision === "rejection" ? "rejection:" : "label:") + name, canonical(entry));
      return entry;
    });
    // Commit the audit record before reporting the negative decision.
    if (result.decision === "rejection") throw new Error("Rejected by evaluation evidence. Label unchanged.");
    return result;
  }

  return {
    history, audit,
    label(name) {
      const last = history(name).at(-1);
      if (last) return { revision: last.revision, composition: last.composition };
    },
    move: (...args) => change("move", ...args),
    rollback: (...args) => change("rollback", ...args),
  };
}
