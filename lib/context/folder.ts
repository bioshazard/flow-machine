import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Source } from "./index.ts";

const exec = promisify(execFile);
const maxBytes = 64_000;
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

// Scout a trusted project before it has a Git history. Never initialize it or
// traverse another checkout. A reference from an earlier search grants no access.
export function folder(root: string, visible: (path: string) => boolean,
  allowText: (text: string) => boolean = () => true): Source {
  const cwd = realpathSync(root);
  const project = stat(cwd)!;
  function checkRoot() {
    const info = stat(cwd);
    if (!info?.isDirectory() || info.dev !== project.dev || info.ino !== project.ino || realpathSync(cwd) !== cwd) {
      throw new Error("Project folder changed.");
    }
  }
  const allowed = (ref: string) => ref.length <= 512 && !/[\\:\x00-\x1f\uFFFD]/.test(ref) &&
    ref.split("/").every(part => part && !part.startsWith(".") && part !== "node_modules") && visible(ref);

  function candidate(ref: string) {
    if (!allowed(ref)) return;
    let path = cwd;
    let info;
    for (const part of ref.split("/")) {
      path = join(path, part);
      info = stat(path);
      if (!info || info.isSymbolicLink() || (info.isDirectory() && stat(join(path, ".git")))) return;
    }
    if (info?.isFile() && info.nlink === 1 && info.size <= maxBytes) return info;
  }

  // Git's no-index grep honors .gitignore even outside a repository. Pass
  // only prefiltered, size-bounded literal paths, never an unrestricted grep.
  async function included(paths: string[], signal: AbortSignal) {
    if (!paths.length) return [];
    try {
      const { stdout } = await exec("git", [
        "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "--literal-pathspecs",
        "grep", "--no-index", "--exclude-standard", "--no-textconv", "-Ilz", "-e", "", "--", ...paths,
      ], {
        cwd, signal, timeout: 5_000, maxBuffer: 128_000,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
          GIT_CEILING_DIRECTORIES: dirname(cwd), GIT_OPTIONAL_LOCKS: "0" },
      });
      signal.throwIfAborted();
      checkRoot();
      return stdout.split("\0").filter(path => paths.includes(path));
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && "code" in error && error.code === 1) return [];
      throw new Error("Could not inspect project files.");
    }
  }

  return {
    id: "folder", description: "Find local text files by path in this project. An empty query lists files.",
    async search(query, signal) {
      signal.throwIfAborted();
      checkRoot();
      const paths: string[] = [];
      const match = query.toLowerCase();
      let remaining = 2_000;
      function walk(prefix: string) {
        const dir = opendirSync(join(cwd, prefix));
        try {
          while (remaining-- > 0 && paths.length < 100) {
            const entry = dir.readSync();
            if (!entry) break;
            const ref = prefix + entry.name;
            if (entry.isDirectory() && allowed(ref) && !stat(join(cwd, ref, ".git"))) walk(ref + "/");
            if (entry.isFile() && ref.toLowerCase().includes(match) && candidate(ref)) paths.push(ref);
          }
        } finally { dir.closeSync(); }
      }
      walk("");
      return (await included(paths, signal)).map(ref => ({ ref, title: ref }));
    },
    async read(ref, signal) {
      signal.throwIfAborted();
      checkRoot();
      const info = candidate(ref);
      if (!info || !(await included([ref], signal)).length) throw new Error("Unavailable file.");
      const path = join(cwd, ref);
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const current = fstatSync(fd);
        if (realpathSync(path) !== path || current.ino !== info.ino || current.dev !== info.dev ||
          !current.isFile() || current.nlink !== 1 || current.size > maxBytes) throw new Error("Unavailable file.");
        const bytes = Buffer.alloc(current.size);
        if (readSync(fd, bytes) !== bytes.length) throw new Error("Incomplete file.");
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (text.includes("\0") || /-----BEGIN .*PRIVATE KEY-----/.test(text) || !allowText(text)) throw new Error("Unavailable text.");
        return text;
      } finally { closeSync(fd); }
    },
  };
}
