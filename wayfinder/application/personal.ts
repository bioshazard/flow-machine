import type { State } from "./ports.ts";

// A foreground request has no dispatch, approval or history-writing port.
export type PersonalSkill = {
  name: string;
  description: string;
  run(input: {
    args: string; cwd: string; snapshot: ReturnType<typeof personalContext>; verifiedOrigin?: string;
    model: string; signal: AbortSignal;
    authorize?: (argv: readonly string[], signal: AbortSignal) => Promise<boolean>;
    choose?: (message: string, options: { value: string; label: string }[]) => Promise<string | undefined>;
  }): Promise<string>;
};

export function personalContext(state: State) {
  const { map, prototype, phase, message, spec, tickets } = state;
  const proposal = map?.pending?.proposal;
  const recent = state.discussion ?? prototype?.discussion ?? (phase === "mapping" && map?.conversation.length ? map.conversation : state.conversation);
  const chart = proposal?.type === "chart" ? proposal.chart : undefined;
  return {
    phase, current: message.slice(0, 2400),
    recent: recent.slice(-4).map(({ role, text }) => ({ role, text: text.slice(0, 800) })),
    goal: map?.destination.slice(0, 1000),
    active: map?.questions.find(q => q.id === map.active)?.question.slice(0, 1000),
    decisions: map?.decisions.slice(-12).map(d => d.text.slice(0, 400)),
    draft: chart?.destination.slice(0, 1000) ?? (proposal?.type === "decision" ? proposal.decision.text.slice(0, 1000) : undefined),
    prototype: prototype?.report?.slice(0, 1600),
    spec: spec?.body.slice(0, 1800),
    tasks: (tickets ?? chart?.questions ?? map?.questions)?.slice(0, 24).map(task =>
      ({ id: task.id.slice(0, 80), title: task.title.slice(0, 140),
        blockedBy: ("blockedBy" in task ? task.blockedBy : task.dependsOn).slice(0, 8).map(key => key.slice(0, 80)) })),
  };
}
