import { pauseForBaseline } from "./baseline.ts";
import { runStep } from "./step.ts";
import type { Ports, Prototype, State } from "./ports.ts";

type Save = (s: State, history?: string | null) => State;

function message({ kind, report, instructions, verified }: Prototype) {
  const prompt = kind === "ui" && !verified ? "Use /verify <origin> before giving feedback."
    : kind === "ui" ? "Variant navigation checked. Ask about a variant or tell me which parts to keep and why."
    : "Ask about the behavior, try another scenario or tell me what to keep and why.";
  return [report, instructions, prompt].filter(Boolean).join("\n\n");
}

async function unchanged(ports: Ports, s: State) {
  const matches = await ports.git.base() === s.base;
  ports.signal.throwIfAborted();
  if (!matches && s.phase !== "mapping") throw new Error("The project changed. Use /back to reconsider the prototype.");
  return matches;
}

async function ready(ports: Ports, s: State) {
  const demo = s.prototype;
  if (!demo?.artifact || !demo.commit || !demo.report) throw new Error("No prototype ready.");
  if (!await unchanged(ports, s) || !ports.prototype.locate(demo.artifact, demo.kind)) {
    throw new Error("Project or prototype changed. Use /resume to regenerate the prototype.");
  }
  return { ...demo, artifact: demo.artifact, commit: demo.commit, report: demo.report };
}

// Help with a failed launch without treating an unverified screen as evidence.
export async function discussDemo(ports: Ports, s: State, text: string, save: Save, leave: () => State) {
  const request = { role: "user", text } as const;
  const result = await ports.invoke({ slot: "discuss", situation: "prototype",
    context: JSON.stringify({ question: s.prototype!.brief, instructions: s.prototype!.instructions,
      verified: false, next: !s.prototype!.artifact ? "Use /resume to prepare the demo or /back to leave it."
        : "Verify the running UI with /verify <origin> or use /back to discuss without it." }),
    conversation: [...(s.discussion ?? []), request] });
  if (result.kind === "leave") return leave();
  const { discussion, ...current } = s;
  return result.kind === "present" ? save(current)
    : save({ ...current, discussion: [request, { role: "assistant", text: result.text }] });
}

export async function checkDemo(ports: Ports, s: State) {
  const demo = await ready(ports, s);
  if (demo.kind === "ui" && !demo.verified) throw new Error("Use /verify <origin> before giving feedback, or /back to keep discussing the question.");
  return demo;
}

export async function verifyDemo(ports: Ports, s: State, origin: string, save: Save) {
  const demo = await ready(ports, s);
  if (demo.kind !== "ui") throw new Error("Only UI prototypes need verification.");
  return runStep(ports, "verify", async () => {
    await ports.prototype.verify(demo.artifact, origin);
    await ready(ports, s);
    const prototype = { ...demo, verified: true as const, verifiedOrigin: origin };
    return save({ ...s, prototype, message: message(prototype) });
  });
}

// Both a map question and a standalone interview can lend control to the same
// disposable prototype. Keep the caller's map and transcript out of the brief.
export async function startDemo(ports: Ports, s: State, kind: Prototype["kind"], brief: string,
  save: Save, history?: string | null) {
  const phase = s.phase === "mapping" ? "mapping" : "prototyping";
  const pause = await pauseForBaseline(ports, s, save, history);
  if (pause) return pause;
  const pending = save({ ...s, phase, base: await ports.git.base(), prototype: { kind, brief }, message: brief }, history);
  return prepare(ports, pending, save);
}

export async function resumeDemo(ports: Ports, s: State, save: Save) {
  if (!s.prototype) throw new Error("No prototype to resume.");
  const { kind, brief, artifact } = s.prototype;
  const sameBase = await unchanged(ports, s);
  if (sameBase && artifact && ports.prototype.locate(artifact, kind)) {
    if (s.phase !== "mapping" || s.map?.conversation.length) return s;
    return save({ ...s, message: message(s.prototype) });
  }
  // A replacement must earn its own verification, even if generation fails.
  if (!sameBase || artifact) return startDemo(ports, s, kind, brief, save);
  return prepare(ports, s, save);
}

async function prepare(ports: Ports, s: State, save: Save) {
  const { kind, brief } = s.prototype!;
  const { artifact, commit, report, instructions } = await ports.prototype.prepare(kind, brief);
  const phase = s.phase === "mapping" ? "mapping" : "prototype";
  const prototype = { kind, brief, artifact, commit, report, ...(instructions && { instructions }) };
  const demo: State = { ...s, phase, prototype, message: message(prototype) };
  await ready(ports, demo);
  return save(demo);
}
