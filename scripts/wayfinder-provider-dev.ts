// Bun resolves symlinks before startup, so the launch path cannot tell us the channel.
import { serveInstalled } from "./wayfinder-provider.ts";

if (import.meta.main) await serveInstalled("dev");
