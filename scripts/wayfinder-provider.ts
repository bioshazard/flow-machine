// Installed alongside each release. Only the host selects executable paths.
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { serve } from "../lib/acp/index.ts";
import { routeSessions } from "../lib/session-router.ts";
import { digest } from "../lib/runshape/core/index.ts";
import { sourceTree } from "../lib/runshape/source/index.ts";
import { pinnedExecutable } from "../wayfinder/compose.ts";

export const channels = { stable: "current", dev: "dev" } as const;
export type Channel = keyof typeof channels;

export function executableKey(root: string) {
  const app = join(root, "wayfinder");
  return digest(sourceTree(root).executable(join(app, "compose.ts"), [join(app, "recipes.ts")])).slice(7);
}

export function installedProvider(home: string, args: string[], channel: Channel = "stable") {
  async function load(link: string, key?: string) {
    const path = realpathSync(link);
    if (dirname(path) !== join(home, "releases")) throw new Error("Release outside the installation.");
    const actual = executableKey(path);
    if (key ? key !== actual : !existsSync(join(home, "executables", actual))) {
      throw new Error("The installed Wayfinder release does not match this session.");
    }
    // Resolve the link before importing. Bun caches modules by path, while a
    // long-lived ACP process may serve new sessions after an upgrade.
    const entry: typeof import("../wayfinder/cli.ts") = await import(join(path, "wayfinder/cli.ts"));
    return entry.provider(args, channel === "dev" ? "generous" : "standard");
  }
  return routeSessions("wayfinder", {
    current: () => load(join(home, channels[channel])),
    pin(cwd, id) {
      const pin = pinnedExecutable(cwd, id);
      return pin && digest(pin).slice(7);
    },
    async load(key) {
      const link = join(home, "executables", key);
      return existsSync(link) ? load(link, key) : undefined;
    },
  });
}

export function serveInstalled(channel: Channel) {
  const home = resolve(realpathSync(import.meta.dir), "../../..");
  return serve(installedProvider(home, Bun.argv.slice(2), channel));
}

if (import.meta.main) await serveInstalled("stable");
