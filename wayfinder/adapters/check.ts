import { basename } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { CheckFailure, CheckInterrupted, CommandFailure } from "../application/ports.ts";

export function hasSeparateQuickCheck(check: readonly string[], quickCheck?: readonly string[]) {
  return !!quickCheck && (quickCheck.length !== check.length || quickCheck.some((arg, i) => arg !== check[i]));
}

// Appending a file is meaningful only for a recognized, unfiltered test command.
export function supportsTestFile(check: readonly string[]) {
  const [program, action, flag, value] = check;
  return !!program && basename(program) === "bun" && action === "test" &&
    (check.length === 2 || (check.length === 4 && flag === "--timeout" && /^\d+$/.test(value)));
}

// Recognize runner diagnostics on the original streams, independently of
// truncation and presentation. A test title mentioning an error is not one.
function interruption(line: string) {
  if (!/EBADF|EEXIST|SQLiteError|timed out after/.test(line)) return;
  const detail = Bun.stripANSI(line).trim();
  if (/^\^ this test timed out after \d{1,9}ms\.?$/.test(detail)) return { reason: "timeout", detail } as const;
  if (/^SQLiteError: disk I\/O error$/.test(detail) || /^code: ["']EBADF["'],?$/.test(detail) ||
    /^(?:[Ee]rror: )?EEXIST: file already exists, epoll_ctl$/.test(detail) ||
    /^(?:(?:[Ee]rror|Received message): ["']?)?EBADF: bad file descriptor\b/.test(detail)) {
    return { reason: "io", detail: detail.slice(0, 160) } as const;
  }
}

type Interruption = ReturnType<typeof interruption>;

// Even when both are present, a spent timeout must wait for the operator.
function preferTimeout(first: Interruption, next: Interruption) {
  return first?.reason === "timeout" ? first : next ?? first;
}

// Keep successful receipts unchanged. For failures, reserve space on each
// stream for diagnostics that can scroll past before the test summary.
function commandOutput() {
  let head = "", tail = "", pending = "", failures = "", details = "";
  let issue: Interruption;
  function append(text: string) {
    head = (head + text).slice(0, 32_000);
    tail = (tail + text).slice(-900);
    const lines = (pending + text).split(/[\r\n]/);
    pending = lines.pop()!.slice(0, 500);
    for (const line of lines) {
      if (line.includes("(pass)")) continue;
      issue = preferTimeout(issue, interruption(line));
      if (line.includes("(fail)")) failures = (failures + line + "\n").slice(0, 500);
      else if (/error\b|\b(fail|failed|failure|fatal|panic|expected|received)\b/i.test(line)) {
        details = (details + line + "\n").slice(0, 500);
      }
    }
  }
  function excerpt() {
    if (head.length <= 1_900) return head;
    const highlights = [failures, details].map(text => text.trim()).filter(text => text && !tail.includes(text));
    if (!highlights.length) highlights.push(head.slice(0, 500).trimEnd());
    return [...highlights, "…", tail].join("\n");
  }
  // The Bun footer often falls beyond the 32 KB receipt. Forward only its
  // numeric lines. Even a test name can contain private project data.
  function totals() {
    return Bun.stripANSI(tail).match(/^[ \t]*\d{1,9} pass\r?\n(?:[ \t]*\d{1,9} skip\r?\n)?[ \t]*\d{1,9} fail[ \t]*$/m)?.[0].trim();
  }
  return { append, excerpt, totals, get receipt() { return head; }, get issue() { return preferTimeout(issue, interruption(pending)); } };
}

// Presentation only. Keep the excerpt intact for debugging and inspection.
function summary(kind: string, excerpt: string) {
  const lines = Bun.stripANSI(excerpt).split(/[\r\n]+/).map(line => line.trim()).filter(Boolean);
  const short = (text: string) => text.length > 160 ? text.slice(0, 159) + "…" : text;
  // Bun repeats failed tests at the end, alongside timeouts and totals.
  const failed = lines.findLastIndex(line => line.startsWith("(fail) "));
  if (failed >= 0) {
    const title = lines[failed].slice(7).replace(/\s+\[[\d.]+ms\]$/, "");
    const timeout = lines[failed + 1]?.match(/^\^ this test timed out after (\d{1,9})ms\.?$/);
    const totals = lines.slice(failed + 1).join("\n").match(/^(\d{1,9}) pass\n(?:(\d{1,9}) skip\n)?(\d{1,9}) fail$/m);
    const reason = timeout ? ` timed out after ${Number(timeout[1]) / 1000}s` : "";
    const counts = totals ? ` ${totals[1]} passed, ${totals[3]} failed` + (totals[2] ? `, ${totals[2]} skipped.` : ".") : "";
    return `${kind} failed. “${short(title)}”${reason}.${counts}`;
  }
  const detail = lines.find(line => /error\b|\b(fatal|panic)\b/i.test(line)) ?? lines[0];
  return detail ? kind + " failed.\n" + short(detail) : kind + " failed.";
}

// Project code is trusted. Avoid passing host credentials or exposing argv in errors.
async function runCommand(kind: "Check" | "Worktree preparation", cwd: string, argv: readonly string[], signal: AbortSignal,
  minutes = 10, report?: (totals: string) => void) {
  signal.throwIfAborted();
  const [program, ...args] = argv;
  if (!program) throw new Error("Expected a project command.");
  const group = process.platform !== "win32";
  const stop = AbortSignal.any([signal, AbortSignal.timeout(minutes * 60_000)]);
  const stdout = commandOutput(), stderr = commandOutput();
  let code: number | null;
  try {
    const child = spawn(program, args, {
      cwd, env: { PATH: process.env.PATH }, detached: group, stdio: ["ignore", "pipe", "pipe"],
    });
    // Stop package managers and their subprocesses before Git removes the worktree.
    function cancel() {
      if (!child.pid) return;
      try {
        if (group) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { /* Already exited. */ }
    }
    stop.addEventListener("abort", cancel, { once: true });
    try {
      child.stdout.setEncoding("utf8").on("data", stdout.append);
      child.stderr.setEncoding("utf8").on("data", stderr.append);
      [code] = await once(child, "close");
    } finally {
      stop.removeEventListener("abort", cancel);
    }
  } catch {
    signal.throwIfAborted();
    throw new Error(kind + " could not start.");
  }
  signal.throwIfAborted();
  if (stop.aborted) {
    const message = kind + " timed out after " + minutes + " minutes.";
    if (kind === "Check") throw new CheckInterrupted("timeout", message, message);
    throw new Error(message);
  }
  const output = (stdout.receipt + stderr.receipt).trim().slice(0, 32_000);
  if (report) {
    const totals = stderr.totals() ?? stdout.totals();
    if (totals) report(totals);
  }
  if (code === 0) return output || "Passed.";
  const excerpt = stdout.receipt.length + stderr.receipt.length <= 3_900
    ? output : [stdout.excerpt(), stderr.excerpt()].join("\n").trim();
  const failure = (kind + " failed.\n" + excerpt).trim();
  // A failed install is an infrastructure problem. Keep a checked sibling for retry.
  if (kind === "Check" && code !== null) {
    const issue = preferTimeout(stdout.issue, stderr.issue);
    if (issue) {
      const diagnostic = excerpt.includes(issue.detail) ? failure : failure + "\n" + issue.detail;
      const message = issue.reason === "io" ? "An I/O error interrupted the project check." : summary(kind, excerpt);
      throw new CheckInterrupted(issue.reason, diagnostic, message);
    }
    throw new CheckFailure(failure, summary(kind, excerpt));
  }
  throw new CommandFailure(failure, summary(kind, excerpt));
}

export function runCheck(cwd: string, check: readonly string[], signal: AbortSignal, stage?: "final", report?: (totals: string) => void) {
  return runCommand("Check", cwd, check, signal, stage === "final" ? 30 : 10, report);
}

export async function runPreparation(cwd: string, prepare: readonly string[], signal: AbortSignal) {
  await runCommand("Worktree preparation", cwd, prepare, signal);
}
