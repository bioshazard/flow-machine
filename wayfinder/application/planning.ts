import { focus } from "./research.ts";
import { validateGrill } from "../domain/contracts.ts";
import { mergeNotes } from "../domain/documents.ts";
import { noteContext } from "./documents.ts";
import { planningContext, withScouts } from "./evidence.ts";
import { accept, frontier, InvalidChart, sameQuestion, validateChart, waitingFor, type Planning, type Proposal, type Question } from "../domain/planning.ts";
import type { ActivePrototype } from "../domain/prototypes.ts";
import { constraints, isMappingInput, mapAgreement, overview, pauseMessage, prerequisiteEvidence, preview } from "./mapping.ts";
import { checkDemo, discussDemo, resumeDemo, startDemo, verifyDemo } from "./prototype.ts";
import type { Command, Ports, Prototype, State } from "./ports.ts";

// While mapping, the private checkpoint holds the suspended interview and at
// most one survey or question. Only the executor interprets either transcript.
type MapHistory = { parent?: string; local?: { history: string; resumeFrom: number } };
type Save = (s: State, history?: string | null) => State;

export async function planning(ports: Ports, state: State, command: Command, save: Save, history?: string | null): Promise<State> {
  const { invoke, signal } = ports;
  const opening = state.phase !== "mapping";
  let transcripts: MapHistory = {};
  if (opening && !state.map?.revision) transcripts.parent = history ?? undefined;
  if (!opening && history) transcripts = JSON.parse(history);
  const { discussion, ...clean } = state;
  state = clean;
  let map: Planning = state.map ?? {
    destination: state.message, notes: "", fog: [], questions: [], decisions: [],
    conversation: [], revision: 0, serial: 0,
  };
  const text = command.type === "say" ? command.text.trim() : "";
  function checkpoint(message: string) {
    signal.throwIfAborted();
    state = save({ ...state, phase: "mapping", map, message },
      transcripts.parent || transcripts.local ? JSON.stringify(transcripts) : null);
    return state;
  }
  function append(role: "user" | "assistant", text: string) {
    const { paused, conversation, ...rest } = map;
    map = { ...rest, conversation: [...conversation, { role, text }] };
  }
  function ask(message: string) {
    append("assistant", message);
    return checkpoint(message);
  }
  function exchange() {
    let next: string | undefined;
    return {
      planning: { ...transcripts.local, stage(value: string) { next = value; } },
      // Drafts may still be discarded. Only questions and saved progress
      // advance the cursor past the public messages Pi already saw.
      reply(message: string, paused?: Question) {
        append("assistant", message);
        transcripts.local = next === undefined ? undefined : { history: next, resumeFrom: map.conversation.length };
        if (paused) map = { ...map, paused: true };
        return checkpoint(paused ? pauseMessage(paused, message) : message);
      },
    };
  }
  function demoFor(question: Question): Prototype | undefined {
    if (map.withoutDemo && map.active === question.id) return;
    if (question.kind !== "prototype-ui" && question.kind !== "prototype-logic") return;
    const scenario = map.active === question.id ? map.scenario : undefined;
    const kind = scenario?.kind ?? (question.kind === "prototype-ui" ? "ui" : "logic");
    const brief = [scenario?.brief ?? question.question, prerequisiteEvidence(map, question)].filter(Boolean).join("\n");
    return { kind, brief };
  }
  function matches(demo: Prototype) {
    return state.prototype?.kind === demo.kind && state.prototype.brief === demo.brief;
  }
  async function feedback(demo: Prototype) {
    if (!matches(demo)) throw new Error("No matching prototype. Use /resume to prepare it.");
    const { kind, brief, report, artifact, commit } = await checkDemo(ports, state);
    return { kind, brief, report, artifact, commit };
  }

  async function review(choice?: "save" | "discard"): Promise<State> {
    const { proposal } = map.pending!;
    const summary = preview(map, proposal);
    checkpoint(summary);
    const action = choice ?? await ports.choose?.(summary).catch(() => undefined);
    signal.throwIfAborted();
    if (action === "discard") {
      const { pending, ...rest } = map;
      map = rest;
      return ask("Draft discarded. What should change?");
    }
    if (action !== "save") return state;
    if (proposal.type === "decision" && proposal.decision.kind === "answer") {
      const { id: questionId, text: verdict } = proposal.decision;
      const demo = demoFor(map.questions.find(q => q.id === questionId)!);
      if (demo) {
        const prototype = await feedback(demo);
        state = { ...state, evidence: [...(state.evidence ?? []), { ...prototype, verdict, questionId }] };
      }
    }
    // Saving the chart replaces the prose baseline with the reviewed questions and notes.
    const { prototype, base, agreement, ...rest } = state;
    state = rest;
    map = accept(map, proposal);
    transcripts = {};
    if (proposal.type === "chart" && state.evidence) {
      state.evidence = state.evidence.filter(e => !e.questionId || map.decisions.some(d => d.id === e.questionId));
    }
    checkpoint("Decision map saved. Use /resume to continue.");
    return advance();
  }
  function stage(proposal: Proposal) {
    // Re-proposing identical content after discard must mint a fresh review ID.
    const serial = map.serial + 1;
    const id = ports.revision([state.conversation, map.revision, serial, proposal]);
    map = { ...map, serial, pending: { id, proposal } };
    return review();
  }

  async function survey(validationError?: string): Promise<State> {
    const { destination, notes, fog, conversation } = map;
    const turn = exchange();
    const { index, readPlanningTicket } = planningContext(map, ports.objects);
    const { result: chart, sources } = await withScouts(invoke, state, { slot: "plan", destination, notes, fog, conversation, ...index,
      ...(validationError && { validationError }),
      ...(!map.revision && state.agreement && { priorAgreement: state.agreement }) },
      { planning: turn.planning, readPlanningTicket });
    // Only the read-only survey can retry. Discard rejected sources and
    // staged history, and leave the map untouched until a draft is valid.
    if (chart.kind === "draft") {
      try {
        validateChart(map, chart);
      } catch (error) {
        if (!(error instanceof InvalidChart)) throw error;
        signal.throwIfAborted();
        if (!validationError) return survey(error.message);
        return checkpoint("I couldn’t update the map. " + error.message +
          " Your saved decisions are unchanged. Use /resume to retry or describe what should change.");
      }
    }
    state = { ...state, ...sources };
    if (chart.kind === "clarify") return turn.reply(chart.text);
    return stage({ type: "chart", chart });
  }
  async function grill(question: Question, prototype?: ActivePrototype) {
    const topic = map.withoutDemo ? { ...question, kind: "grilling" as const } : question;
    const turn = exchange();
    const { index, readPlanningTicket } = planningContext(map, ports.objects, question);
    const job = { slot: "grill" as const, ...focus(map, topic), ...noteContext(state), ...(readPlanningTicket && index),
      conversation: map.conversation, ...(prototype && { prototype }) };
    const { result, sources } = await withScouts(invoke, state, job, { planning: turn.planning, readPlanningTicket });
    if (prototype) await checkDemo(ports, state);
    state = { ...state, ...sources };
    if (result.kind === "ask") return turn.reply([result.text, constraints(map, question)].filter(Boolean).join("\n\n"));
    if (!map.conversation.some(m => m.role === "user")) throw new Error("A decision needs a human response.");
    if (result.kind === "pause") return turn.reply(result.text, question);
    if (result.kind === "prototype-ui" || result.kind === "prototype-logic") {
      validateGrill(job, result);
      return start(question, { kind: result.kind === "prototype-ui" ? "ui" : "logic", brief: result.text });
    }
    if (result.kind === "replan") {
      const { prototype, base, ...rest } = state;
      state = rest;
      const { active, scenario, ...restMap } = map;
      // Hand off the resolved change and the person's request, leaving the
      // rest of the question (including any demo discussion) behind.
      transcripts = {};
      map = { ...restMap, reassess: true,
        conversation: [{ role: "assistant", text: result.text }, map.conversation.at(-1)!] };
      checkpoint("Checking which decisions would change.");
      return survey();
    }
    const { text, followUp } = result;
    const kind = question.kind === "research" && result.kind === "answer" ? "assumption" : result.kind;
    return stage({ type: "decision", decision: { id: question.id, title: question.title, kind, text, citations: [],
      ...(result.notes?.length && { notes: mergeNotes([], result.notes) }) }, followUp });
  }

  async function advance(): Promise<State> {
    if (map.reassess) return survey();
    while (true) {
      signal.throwIfAborted();
      const updated = ports.research.collect(map);
      if (updated !== map) {
        map = updated;
        checkpoint("Research updated. Use /resume to continue.");
      }
      const ready = frontier(map);
      if (!ready.length) break;
      ports.research.start(map);
      const question = ready.find(q => q.kind !== "research");
      if (question) return start(question);
      await ports.research.wait();
    }
    const blocked = map.waiting?.[0];
    if (blocked) {
      map = { ...map, active: blocked.id, conversation: [] };
      const title = map.questions.find(q => q.id === blocked.id)!.title;
      if (blocked.interrupted) {
        const draft = map.drafts?.some(d => d.id === blocked.id);
        return ask(title + " · Research paused\n\n" + blocked.reason + "\n\n" +
          (draft ? "Read the cited progress with /research " + blocked.id + ". Use /resume to continue from the handoff."
            : "Use /resume to retry this question from the start.") +
          " Or describe how to split or narrow the question for review.");
      }
      return ask(title + " · " + blocked.reason +
        "\n\nCan you point to a source listed in /access or choose an explicit assumption? New access requires a new effort. " +
        "Use /resume to check again or /skip <reason> to exclude it.");
    }
    if (map.fog.length) return ask("What can we clarify next?\n\n" + map.fog.join("\n"));
    return save({ ...state, map, phase: "mapped", agreement: mapAgreement(map),
      message: "Map complete. Preparing a test proposal." }, null);
  }

  async function start(question: Question, scenario?: Planning["scenario"]): Promise<State> {
    transcripts = {};
    // Retire the old artifact and its conversation before generation can fail.
    const { prototype, ...rest } = state;
    state = rest;
    const { withoutDemo, paused, scenario: previous, ...chart } = map;
    map = { ...chart, active: question.id, conversation: [], ...(scenario && { scenario }) };
    checkpoint(question.title + " · " + question.question);
    const demo = demoFor(question);
    if (demo) return startDemo(ports, state, demo.kind, demo.brief, save);
    return grill(question);
  }

  if (opening) {
    const { change, ...rest } = state;
    state = rest;
    if (map.revision && change) append("assistant", change);
    if (text) append("user", text);
    if (!map.revision) {
      return ask("❓ **Q1** - **Goal and scope**: Is this what you want us to plan for?\n\n➡️ " + map.destination +
        "\n\nSay yes or tell me what to change before we map the open decisions.");
    }
    const { agreement, ...saved } = state;
    state = saved;
    checkpoint("Charting the open decisions.");
    return survey();
  }
  const current = map.questions.find(q => q.id === map.active);
  const demo = current && demoFor(current);
  function leaveDemo() {
    const { prototype, base, ...rest } = state;
    state = rest;
    transcripts = {};
    const { scenario, ...chart } = map;
    map = { ...chart, withoutDemo: true, conversation: [] };
    return ask("We can settle this without the demo. " + current!.question);
  }
  if (command.type === "back") {
    if (demo && !map.pending) return leaveDemo();
    if (map.pending || map.revision) return checkpoint("Use /map to review the current map. Only unsaved planning can return to the interview.");
    const message = "Back to the interview. What should we settle next?";
    const { map: unused, route, ...rest } = state;
    // Intake already recorded the opening request. Keep the person's subsequent corrections.
    const replies = map.conversation.slice(1).filter(m => m.role === "user");
    return save({ ...rest, phase: "question", message,
      ...(transcripts.parent && { resumeFrom: state.resumeFrom ?? state.conversation.length }),
      conversation: [...state.conversation, ...replies, { role: "assistant", text: message }] }, transcripts.parent ?? null);
  }
  if (command.type === "say" && !isMappingInput(text)) return checkpoint("Use /map to review the current map.");
  if (text.startsWith("/review ")) {
    const [, action, id] = text.split(" ");
    if (!map.pending || id !== map.pending.id) return checkpoint("This draft is no longer current. Use /map to review.");
    return review(action === "save" ? "save" : "discard");
  }
  if (map.pending) {
    if (text === "/map" || command.type === "resume") return review();
    if (!text || text.startsWith("/")) return checkpoint("Use /map to review the draft.");
    const request = { role: "user", text } as const;
    const proposal = map.pending.proposal;
    const summary = preview(map, proposal);
    const background = proposal.type === "decision" ? prerequisiteEvidence(map, current!)
      : map.revision ? overview(map) : "";
    const result = await invoke({ slot: "discuss", situation: "map", context: [summary, background].filter(Boolean).join("\n\n"),
      conversation: [...(discussion ?? []), request] });
    if (result.kind === "present") return review();
    if (result.kind === "explain") return save({ ...state, discussion: [request, { role: "assistant", text: result.text }] });
    if (result.kind !== "revise") throw new Error("A draft must be reviewed explicitly.");
    const { pending, ...rest } = map;
    map = rest;
    // Carry only unsaved changes into replanning.
    const draft = pending.proposal.type === "chart" ? pending.proposal.chart : undefined;
    const previous = draft ? JSON.stringify({ ...draft, questions: draft.questions.filter(q =>
      !map.questions.some(old => old.id === q.id && sameQuestion(old, q))) }) : summary;
    append("assistant", previous + "\n\nProposed edit · " + result.text);
    append("user", text);
    return pending.proposal.type === "chart" ? survey() : grill(current!, demo && await feedback(demo));
  }
  if (text === "/map" || (!map.revision && text.startsWith("/next"))) return checkpoint(overview(map));
  if (text.startsWith("/skip ") && current) {
    return stage({ type: "decision", decision: { id: current.id, title: current.title, kind: "exclude",
      text: text.slice(6).trim(), citations: [] }, followUp: [] });
  }
  if (command.type === "verify") {
    if (!demo || !matches(demo)) throw new Error("No matching prototype. Use /resume to continue.");
    return verifyDemo(ports, state, command.origin, save);
  }
  if (text.startsWith("/next")) {
    const name = text.slice(5).trim().toLowerCase();
    const ready = frontier(map).filter(q => q.kind !== "research" && (!name || q.title.toLowerCase() === name));
    if (demo || map.conversation.some(m => m.role === "user")) return checkpoint("Finish the open interview first.");
    if (!ready.length || (name && ready.length !== 1)) return checkpoint(overview(map));
    if (ready[0] === current && map.conversation.length) return checkpoint(map.conversation.at(-1)!.text);
    return start(ready[0]);
  }
  if (command.type === "resume") {
    const last = map.conversation.at(-1);
    if (map.paused && current && last) return checkpoint(pauseMessage(current, last.text));
    if (current && current.kind !== "research") ports.research.start(map);
    let prototype: ActivePrototype | undefined;
    if (current && demo) {
      if (!matches(demo)) return start(current, map.scenario);
      // Replacing a demo also invalidates discussion of its old behavior.
      const resumed = await resumeDemo(ports, state, s => save({ ...s, map: { ...map, conversation: [] } }, null));
      if (resumed !== state || !map.conversation.length) return resumed;
      prototype = await feedback(demo);
    }
    if (last?.role === "assistant" && current && waitingFor(map, current)) {
      transcripts = {};
      const { active, waiting, ...rest } = map;
      map = { ...rest, waiting: waiting!.filter(w => w.id !== active), conversation: [] };
      checkpoint("Checking " + current.title + " again.");
      return advance();
    }
    if (last?.role === "assistant") return checkpoint(last.text);
    if (current) return last ? grill(current, prototype) : start(current);
    return !map.revision || last ? survey() : advance();
  }
  if (!text || text.startsWith("/")) return checkpoint(overview(map));
  if (map.revision && !map.reassess && !current && !map.conversation.length) return advance();
  if (current && map.waiting?.some(w => w.id === current.id && w.interrupted)) {
    const { active, ...rest } = map;
    map = { ...rest, reassess: true };
    transcripts = {};
  }
  if (demo && matches(demo) && demo.kind === "ui" && !state.prototype?.verified) {
    return discussDemo(ports, { ...state, ...(discussion && { discussion }) }, text, save, leaveDemo);
  }
  // If feedback finds a stale demo, /resume must be able to replace it.
  if (demo && map.paused) {
    const { paused, ...chart } = map;
    map = chart;
    checkpoint("Checking the prototype before continuing.");
  }
  const prototype = demo && await feedback(demo);
  append("user", text);
  checkpoint("Continuing the interview.");
  return current && !map.reassess ? grill(current, prototype) : survey();
}
