import { execFile } from "node:child_process";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { AuthorizeCommand, Prompt } from "../../lib/agent-session.ts";

const exec = promisify(execFile);
const usage = "Use `$frp-preview this` for a verified prototype, or `$frp-preview list`, `status <slug>`, `expose <slug> <port>` or `remove <slug> <port>`. New previews require login.";
const path = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";

// The host selects a trusted skill directory. No model, project or skill text supplies a command.
export async function preview(args: string, { cwd, directory, signal, authorize, choose, verifiedOrigin }: {
  verifiedOrigin?: string; cwd: string; directory: string; signal: AbortSignal; authorize?: AuthorizeCommand; choose?: Prompt["choose"];
}): Promise<string> {
  signal.throwIfAborted();
  if (/^this(?:\s|$)/i.test(args) && !args.includes("--")) {
    const port = verifiedOrigin?.match(/^http:\/\/(?:localhost|127\.0\.0\.1):(\d+)\/?$/)?.[1];
    if (!port) return "Verify the running app with `/verify http://localhost:<port>` first, or use `$frp-preview expose <slug> <port>`.";
    const slug = basename(cwd).toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 48).replace(/^-|-$/g, "") || "demo";
    args = "expose " + slug + " " + port;
  }
  const words = args.trim().split(/[ \t]+/);
  const [action, slug, port] = words;
  const change = action === "expose" || action === "remove";
  const count = change ? 3 : action === "status" ? 2 : action === "list" ? 1 : 0;
  if (words.length !== count || (slug && !/^[a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?$/.test(slug))) return usage;
  if (change && (!/^[1-9]\d{3,4}$/.test(port) || +port < 1024 || +port > 65535 || +port === 7400)) {
    return "Use the exact development server port (1024–65535, excluding 7400).";
  }
  if (change && !choose) return "No preview changed. Use a client that supports confirmation.";
  const python = Bun.which("python3", { PATH: path, cwd: "/" });
  if (!python || !isAbsolute(directory)) return "The host needs Python 3.11+ and an installed preview helper.";
  const helper = join(directory, "scripts/preview.py");
  const run = async (argv: string[]) => {
    const command = ["-I", helper, ...argv];
    signal.throwIfAborted();
    if (!await authorize?.([python, ...command], signal)) return;
    signal.throwIfAborted();
    const { stdout } = await exec(python, command, {
      cwd, signal, timeout: 60_000, maxBuffer: 16_384, env: { HOME: process.env.HOME, PATH: path },
    });
    return stdout.trim();
  };
  const denied = "Preview command not authorized.";
  try {
    if (action === "expose") {
      const list = await run(["list"]);
      if (list === undefined) return denied;
      if (list.split("\n").some(row => row.startsWith(slug + " ") || row.split(/\s+/).includes("127.0.0.1:" + port))) {
        return "That name or port is already in use. Check `$frp-preview list`.";
      }
    }
    if (change) {
      const question = action === "expose"
        ? `Expose 127.0.0.1:${port} as protected preview “${slug}”? Confirm this is your loopback-only app and safe to share. The route persists until removed.`
        : `Remove preview “${slug}” for 127.0.0.1:${port}? The server will keep running.`;
      const answer = await choose?.(question, [
        { value: "cancel", label: "Cancel" }, { value: action, label: action === "expose" ? "Expose with login" : "Remove preview" },
      ]);
      if (answer !== action) return "No preview changed.";
    }
    // The helper checks the loopback app with the exact Host header, collisions and login gate before registration.
    return await run(words) ?? denied;
  } catch (error) {
    signal.throwIfAborted();
    if (action === "expose" && error instanceof Error && "stderr" in error &&
      String(error.stderr).startsWith("Local HTTP check returned no response.")) {
      return `No HTTP response on 127.0.0.1:${port}. Check the listener and port, then check \`$frp-preview list\` before retrying.`;
    }
    // Raw process errors can contain private host data. A failed write has an uncertain outcome.
    return (action === "expose" ? `Check your app on 127.0.0.1:${port} and its allowed hosts. ` : "") +
      "Preview command failed. Check the host service and `$frp-preview list` before retrying.";
  }
}
