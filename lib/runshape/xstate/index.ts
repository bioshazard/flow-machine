import type { InspectionEvent } from "xstate";

type Observer = { transition(actor: string, from: string, to: string, event: string): void };

// Inspect selected transitions, including eventless and parallel ones. Keep
// payloads, context, and dynamic event names out of the evidence stream.
export function inspectSession(source: Observer | (() => Observer | undefined)) {
  return (event: InspectionEvent) => {
    if (event.type !== "@xstate.microstep") return;
    const observer = typeof source === "function" ? source() : source;
    for (const { source, target, eventType } of event._transitions) {
      observer?.transition(event.actorRef.sessionId, source.id,
        target?.map(node => node.id).join(",") ?? source.id, eventType);
    }
  };
}
