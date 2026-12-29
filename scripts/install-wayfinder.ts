import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { digest } from "../lib/runshape/core/index.ts";
import { channels, executableKey, type Channel } from "./wayfinder-provider.ts";

const entries = { stable: "scripts/wayfinder-provider.ts", dev: "scripts/wayfinder-provider-dev.ts" };

function dependencies(cwd: string) {
  execFileSync(process.execPath, ["install", "--frozen-lockfile", "--ignore-scripts"], { cwd, stdio: ["ignore", "ignore", "inherit"] });
}

function requireRelease(root: string) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  if (git("status", "--porcelain", "--untracked-files=normal") || !git("tag", "--points-at", "HEAD")) {
    throw new Error("Stable requires a clean checkout at a Git tag. Use bun run install:wayfinder:dev for local changes.");
  }
}

// Stage only runtime imports and vendored skill files. Never point a live
// provider at the author's working tree or replace an open installation.
export function installWayfinder(root: string, home: string, options: { channel?: Channel; prepare?: typeof dependencies } = {}) {
  const { channel = "dev", prepare = dependencies } = options;
  if (channel === "stable") requireRelease(root);
  const releases = join(home, "releases");
  mkdirSync(releases, { recursive: true, mode: 0o700 });
  mkdirSync(join(home, "executables"), { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(releases, ".install-"));
  const files: Record<string, string> = {};
  const scan = new Bun.Transpiler({ loader: "ts" });
  function include(file: string) {
    if (Object.hasOwn(files, file)) return;
    if (file.startsWith("..")) throw new Error("Runtime file outside the release");
    const source = join(root, file);
    const body = readFileSync(source, "utf8");
    files[file] = digest(body);
    cpSync(source, join(stage, file));
    if (!file.endsWith(".ts")) return;
    for (const { path } of scan.scanImports(body)) {
      if (path.startsWith(".")) include(join(dirname(file), path));
    }
  }
  try {
    for (const file of [...Object.values(entries), "wayfinder/cli.ts", "package.json", "bun.lock", "tsconfig.json"]) include(file);
    for (const file of new Bun.Glob("wayfinder/vendor/**/*").scanSync({ cwd: root, onlyFiles: true })) include(file);
    const key = executableKey(stage);
    const snapshot = join(releases, digest({ files, key }).slice(7));
    if (!existsSync(snapshot)) {
      prepare(stage);
      renameSync(stage, snapshot);
    }
    // Recipe-only updates share an executable. Preserve its original target
    // for reconnects before moving just this channel's new-session default.
    const index = join(home, "executables", key);
    if (existsSync(index)) {
      const target = realpathSync(index);
      if (dirname(target) !== realpathSync(releases) || executableKey(target) !== key) {
        throw new Error("Restore the pinned Wayfinder executable before installing this release.");
      }
    } else {
      symlinkSync(relative(dirname(index), snapshot), index);
    }
    const link = join(home, channels[channel]);
    const next = link + "." + crypto.randomUUID();
    symlinkSync(relative(home, snapshot), next);
    renameSync(next, link);
    return join(link, entries[channel]);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== "--dev" && args[0] !== "--stable")) {
    throw new Error("Usage: bun scripts/install-wayfinder.ts [--dev | --stable]");
  }
  const channel = args[0] === "--stable" ? "stable" : "dev";
  const data = process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share");
  console.log(installWayfinder(realpathSync(resolve(import.meta.dir, "..")), resolve(data, "flow-machine/wayfinder"), { channel }));
}
