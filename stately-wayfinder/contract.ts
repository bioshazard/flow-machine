export type Scenario = "deliver" | "resume" | "stale" | "repair" | "blocked";

export type Observation =
  | { kind: "approval"; revision: string; build: boolean }
  | { kind: "planned" }
  | { kind: "implement"; revision: string }
  | { kind: "land"; head: string }
  | { kind: "check"; head: string; passed: boolean }
  | { kind: "review"; head: string; axis: "standards" | "spec" }
  | { kind: "returned"; outcome: "delivered" | "blocked" | "rejected"; head?: string };

export type Recording = { revision: string; observations: Observation[] };

export type TracedRecording = Recording & {
  composition: string;
  environment: string;
  graph: string;
  reference: string;
};
