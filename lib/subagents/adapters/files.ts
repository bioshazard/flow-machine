import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { AgentInitialState, AgentTool } from "@earendil-works/pi-agent-core";
import { obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { gitEnvironment, type Checkout } from "./git.ts";

const exec = promisify(execFile);
type Options = { write?: boolean; checks?: Record<string, readonly [string, ...string[]]> };

function definitions(options: Options) {
  const path = str({ minLength: 1 });
  const checks = Object.keys(options.checks ?? {});
  const define = <S extends object>(name: string, description: string, parameters: S) => ({ name, description, parameters });
  return {
    list: define("list", "List Git-visible files, optionally by path prefix.", obj({ prefix: opt(str()) })),
    read: define("read", "Read a repository text file (first 32000 characters).", obj({ path })),
    search: define("search", "Find literal text in tracked files. Returns up to 100 matching lines.",
      obj({ text: str({ minLength: 1 }) })),
    ...(options.write && {
      write: define("write", "Create or replace a UTF-8 file.", obj({ path, content: str() })),
      edit: define("edit", "Replace one exact, unique match in a UTF-8 file.",
        obj({ path, before: str({ minLength: 1 }), after: str() })),
    }),
    ...(checks.length && { check: define("check", "Run a named check: " + checks.join(", "), obj({ name: str() })) }),
  };
}

export function repositoryToolDefinitions(options: Options = {}) {
  return Object.values(definitions(options));
}

function tool<S extends object>(definition: Pick<AgentTool<S>, "name" | "description" | "parameters">,
  run: (args: Static<S>, signal?: AbortSignal) => string | Promise<string>): AgentTool<S> {
  return {
    ...definition, label: definition.name,
    async execute(_id, args, signal) {
      signal?.throwIfAborted();
      const text = await run(args, signal);
      return { content: [{ type: "text", text: text.slice(0, 32_000) || "(empty)" }], details: undefined };
    },
  };
}

// Intended for trusted repositories. Worktrees isolate edits, not arbitrary processes.
export function repositoryTools(checkout: Checkout, grants: Options = {}) {
  // Keep the command arrays private to the tools, even if the caller edits its grants.
  const options = structuredClone(grants);
  const cwd = realpathSync(checkout.cwd);
  const env = gitEnvironment();
  async function file(name: string, signal?: AbortSignal) {
    if (isAbsolute(name) || name.includes("\0") || name.includes("\\")) throw new Error("Expected a relative file path.");
    let target = cwd;
    for (const part of name.split("/")) {
      if (!part || part === "." || part === ".." || part.toLowerCase() === ".git") {
        throw new Error("Invalid repository path.");
      }
      target = join(target, part);
      const info = lstatSync(target, { throwIfNoEntry: false });
      if (info?.isSymbolicLink()) throw new Error("Symlinks are not supported.");
    }
    const info = lstatSync(target, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink > 1)) throw new Error("Expected a regular unlinked file.");
    // Avoid exposing ignored secrets or promising edits Git will omit from the patch.
    try {
      await exec("git", ["check-ignore", "--quiet", "--", name], { cwd, env, signal });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === 1) return target;
      throw error;
    }
    throw new Error("This path is ignored by Git.");
  }
  async function files(signal?: AbortSignal) {
    const { stdout } = await exec("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
      cwd, env, signal, maxBuffer: 8 * 1024 * 1024,
    });
    return stdout.split("\0").filter(Boolean);
  }
  const { list, read, search, write, edit, check } = definitions(options);
  const tools: NonNullable<AgentInitialState["tools"]> = [
    tool(list,
      async ({ prefix = "" }, signal) => (await files(signal)).filter(f => f.startsWith(prefix)).join("\n")),
    tool(read, async ({ path }, signal) => readFileSync(await file(path, signal), "utf8")),
    tool(search, async ({ text }, signal) => {
      try {
        const { stdout } = await exec("git", ["grep", "-I", "-n", "-F", "-e", text, "--", "."], {
          cwd, env, signal, maxBuffer: 2 * 1024 * 1024,
        });
        return stdout.split("\n").slice(0, 100).join("\n");
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === 1) return "No matches.";
        throw error;
      }
    }),
  ];
  if (write && edit) {
    if (!checkout.isolated) throw new Error("File writes require an isolated checkout.");
    tools.push(
      tool(write, async ({ path, content }, signal) => {
        const target = await file(path, signal);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
        return "Written.";
      }),
      tool(edit, async ({ path, before, after }, signal) => {
        const target = await file(path, signal);
        const content = readFileSync(target, "utf8");
        const index = content.indexOf(before);
        if (index < 0 || index !== content.lastIndexOf(before)) throw new Error("Expected exactly one match.");
        writeFileSync(target, content.replace(before, () => after));
        return "Edited.";
      }),
    );
  }
  if (check) {
    const checks = new Map(Object.entries(options.checks ?? {}));
    tools.push(tool(check, async ({ name }, signal) => {
      const command = checks.get(name);
      if (!command) throw new Error("Unknown check.");
      const [program, ...args] = command;
      try {
        const result = await exec(program, args, { cwd, env, signal, timeout: 30_000 });
        return result.stdout + result.stderr || "Passed.";
      } catch (error) {
        signal?.throwIfAborted();
        // execFile's error message includes the host command. Report only the check output.
        const output = error instanceof Error && "stdout" in error && "stderr" in error
          ? String(error.stdout) + String(error.stderr) : "";
        throw new Error(("Check failed.\n" + output).trim().slice(0, 32_000));
      }
    }));
  }
  return tools;
}
