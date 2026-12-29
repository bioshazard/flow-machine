import { MissingSession, type Backend } from "./agent-session.ts";

type Routes = {
  current(): Promise<Backend>;
  pin(cwd: string, id: string): string | undefined;
  load(key: string): Promise<Backend | undefined>;
};

// Choose once per open. The host resolves opaque pins against its own installations.
export function routeSessions(name: string, routes: Routes): Backend {
  return {
    name,
    async open(options) {
      const { cwd, id, resume, signal } = options;
      signal.throwIfAborted();
      let backend: Backend | undefined;
      if (resume) {
        const key = routes.pin(cwd, id);
        if (!key) throw new MissingSession();
        backend = await routes.load(key);
      } else {
        backend = await routes.current();
      }
      signal.throwIfAborted();
      if (!backend) throw new Error("Reinstall this session’s pinned release before resuming.");
      if (backend.name !== name) throw new Error("The installed release belongs to a different provider.");
      return backend.open(options);
    },
  };
}
