// The application owns the conversation. The transport owns wire IDs and protocol negotiation.
export type Model = { id: string; name: string; images: boolean };
export type Image = { data: string; mimeType: string };
export type Message = { role: "user" | "assistant"; text: string; images?: Image[] };
export type Command = { name: string; description: string; input?: { hint: string } };
export type Activity =
  // A snapshot of the current context window in tokens. Never sum across calls.
  | { type: "context"; used: number; size: number; childId?: string }
  // A nested worker is awaited by its parent. A group has no separate work to show on a flat timeline.
  | { type: "child"; id: string; status: "running"; title: string; question: string; background: boolean;
      kind: "search" | "other"; parentId?: string; group?: true }
  | { type: "child"; id: string; status: "joining" | "failed" | "cancelled" }
  | { type: "child"; id: string; status: "completed"; report: string }
  // Only display fields selected by the host belong in input and report. Never forward tool arguments or results.
  | { type: "tool"; id: string; childId?: string; status: "running"; title: string; name?: string;
      input?: Readonly<Record<string, string | number | boolean>>;
      kind?: "read" | "edit" | "search" | "execute" | "other" }
  | { type: "tool"; id: string; childId: string; status: "progress"; title: string }
  | { type: "tool"; id: string; childId?: string; status: "completed" | "failed" | "cancelled"; report?: string }
  | { type: "message"; text: string };

export type Prompt = {
  input: string; images: Image[]; signal: AbortSignal;
  write(text: string): void;
  choose?(message: string, options: { value: string; label: string }[]): Promise<string | undefined>;
};

export type Session = {
  models: Model[];
  model: string;
  // A model may offer its own effort scale. A saved session can lock the
  // selection while still describing all choices for new sessions.
  readonly effort?: {
    current: string;
    options: readonly { id: string; name: string; description?: string }[];
    locked?: boolean;
  };
  commands: Command[];
  history: Message[];
  setModel(id: string): Promise<void>;
  setEffort?(id: string): Promise<void>;
  prompt(turn: Prompt): Promise<void>;
  abort(scope?: { background: boolean }): void | Promise<void>;
  close(): void | Promise<void>;
};

// Permission for one exact invocation. The backend still owns command selection and execution.
export type AuthorizeCommand = (argv: readonly string[], signal: AbortSignal) => Promise<boolean>;
export type AuthorizeTool = (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<boolean>;

// Untrusted, session-local connection details. An offer never authorizes execution.
export type StdioOffer = {
  command: string;
  args: readonly string[];
  env: readonly { name: string; value: string }[];
};
export type StdioServer = (name: string) => StdioOffer | undefined;

export type Backend = {
  name: string;
  open(options: {
    cwd: string; id: string; resume: boolean; clientName?: string;
    // The host can keep independent work visible after a foreground reply ends.
    background?: boolean;
    authorizeCommand?: AuthorizeCommand;
    authorizeTool?: AuthorizeTool;
    stdioServer?: StdioServer;
    signal: AbortSignal; emit(event: Activity): void;
  }): Promise<Session>;
};

export class MissingSession extends Error {}
export class NoModels extends Error {}
