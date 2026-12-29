import { expect, spyOn, test } from "bun:test";
import { runCheck, runPreparation } from "../adapters/check.ts";
import { CheckFailure, CheckInterrupted, CommandFailure, ReworkRequired } from "../application/ports.ts";

const signal = new AbortController().signal;
const command = (script: string) => [process.execPath, "-e", script];

test("long failures keep the failing test, diagnostic and end of both streams", async () => {
  const check = command(`
    const passes = "(pass) other test about errors and failure\\n".repeat(10_000);
    console.log(passes + "stdout complete");
    console.error(passes + "error: wrong value\\n(fail) subscription expiry\\n" + passes + "1 fail");
    process.exitCode = 1;
  `);
  const failure = await runCheck(import.meta.dir, check, signal, "final").catch(error => error);
  expect(failure).toBeInstanceOf(ReworkRequired);
  expect(failure.message.length).toBeLessThan(4_000);
  expect(failure.message).toContain("(fail) subscription expiry");
  expect(failure.message).toContain("error: wrong value");
  expect(failure.message).toContain("stdout complete");
  expect(failure.message).toEndWith("1 fail");
  expect(failure.summary).toBe("Check failed. “subscription expiry”.");
});

test("one short timeout summary replaces repeated Bun failures and unrelated logs", async () => {
  const line = "(fail) cancellation keeps paid access [16233.69ms]";
  const output = [
    "bun test v1.3.14", line, "(pass) unrelated detail\n".repeat(500),
    "1 tests failed:", line, "  ^ this test timed out after 15000ms.",
    " 762 pass", " 1 skip", " 1 fail", " 8001 expect() calls",
  ].join("\n");
  const bad = command(`console.error(${JSON.stringify(output)}); process.exitCode = 1`);
  const failure = await runCheck(import.meta.dir, bad, signal, "final").catch(error => error);
  expect(failure).toBeInstanceOf(CheckInterrupted);
  expect(failure.reason).toBe("timeout");
  expect(failure).not.toBeInstanceOf(ReworkRequired);
  expect(failure.summary).toBe("Check failed. “cancellation keeps paid access” timed out after 15s. 762 passed, 1 failed, 1 skipped.");
  expect(failure.message).toContain(line);
  expect(failure.message).toContain("8001 expect() calls");
});

test("I/O diagnostics survive output truncation without granting permission to edit", async () => {
  for (const line of ["SQLiteError: disk I/O error", 'Received message: "EBADF: bad file descriptor, epoll_ctl"',
    'error: spawn git\n      code: "EBADF"', "error: EEXIST: file already exists, epoll_ctl"]) {
    const bad = command('console.error("error: other detail\\n".repeat(3000) + ' + JSON.stringify(line) +
      ' + "\\n(pass) unrelated test\\n".repeat(3000)); process.exitCode = 1');
    const failure = await runCheck(import.meta.dir, bad, signal, "final").catch(error => error);
    expect(failure).toBeInstanceOf(CheckInterrupted);
    expect(failure.reason).toBe("io");
    expect(failure.message).toContain(line.split("\n").at(-1)!.trim());
    expect(failure.message.length).toBeLessThan(4_000);
  }
});

test("test names do not grant a retry, and a real timeout takes precedence over an I/O error", async () => {
  const titles = command('console.error("(pass) SQLiteError: disk I/O error\\nerror: EEXIST: file already exists, mkdir\\n(fail) EBADF: bad file descriptor"); process.exitCode = 1');
  await expect(runCheck(import.meta.dir, titles, signal)).rejects.toBeInstanceOf(CheckFailure);
  const mixed = command('console.error("SQLiteError: disk I/O error"); console.log("^ this test timed out after 100ms."); process.exitCode = 1');
  await expect(runCheck(import.meta.dir, mixed, signal)).rejects.toMatchObject({ reason: "timeout" });
});

test("an ordinary command shows one diagnostic while inspection keeps the surrounding output", async () => {
  const bad = command('console.error("compiling sources\\nerror: missing helper\\n    at index.ts"); process.exitCode = 1');
  const failure = await runCheck(import.meta.dir, bad, signal).catch(error => error);
  expect(failure.summary).toBe("Check failed.\nerror: missing helper");
  expect(failure.message).toContain("at index.ts");
});

test("short failures and successful check receipts retain their original text", async () => {
  const bad = command('console.error("broken"); process.exitCode = 1');
  await expect(runCheck(import.meta.dir, bad, signal)).rejects.toThrow(/^Check failed\.\nbroken$/);
  await expect(runPreparation(import.meta.dir, bad, signal)).rejects.toThrow(/^Worktree preparation failed\.\nbroken$/);
  expect(await runCheck(import.meta.dir, command('console.log("x".repeat(40_000))'), signal)).toBe("x".repeat(32_000));
  expect(await runCheck(import.meta.dir, command("void 0"), signal)).toBe("Passed.");
});

test("activity gets the Bun footer beyond the receipt limit without forwarding command output", async () => {
  const totals: string[] = [];
  const check = command('console.error("private".repeat(6000) + "\\n 721 pass\\n 4 skip\\n 0 fail\\n 754 expect() calls")');
  const receipt = await runCheck(import.meta.dir, check, signal, undefined, value => totals.push(value));
  expect(receipt.length).toBe(32_000);
  expect(receipt).not.toContain("721 pass");
  expect(totals).toEqual(["721 pass\n 4 skip\n 0 fail"]);
});

test("a single long preparation line keeps its beginning and end", async () => {
  const bad = command('console.error("install " + "x".repeat(100_000) + " unavailable"); process.exitCode = 1');
  const failure = await runPreparation(import.meta.dir, bad, signal).catch(error => error);
  expect(failure).toBeInstanceOf(CommandFailure);
  expect(failure).not.toBeInstanceOf(ReworkRequired);
  expect(failure.summary).toStartWith("Worktree preparation failed.\ninstall ");
  expect(failure.summary.length).toBeLessThan(200);
  expect(failure.message).toStartWith("Worktree preparation failed.\ninstall ");
  expect(failure.message).toEndWith("unavailable");
  expect(failure.message.length).toBeLessThan(4_000);
});

test("cancelling final verification preserves the caller's reason", async () => {
  const controller = new AbortController();
  const result = runCheck(import.meta.dir, command("await Bun.sleep(2000)"), controller.signal, "final");
  const reason = new Error("Stopped by caller");
  controller.abort(reason);
  await expect(result).rejects.toBe(reason);
});

test("only final verification gets thirty minutes", async () => {
  const timeout = spyOn(AbortSignal, "timeout");
  try {
    const ok = command("void 0");
    await runPreparation(import.meta.dir, ok, signal);
    await runCheck(import.meta.dir, ok, signal);
    await runCheck(import.meta.dir, ok, signal, "final");
    expect(timeout.mock.calls).toEqual([[600_000], [600_000], [1_800_000]]);
  } finally { timeout.mockRestore(); }
});
