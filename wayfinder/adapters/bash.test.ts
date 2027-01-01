import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashSession } from "./bash.ts";

const signal = new AbortController().signal;
function fixture() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "Bash user's $(touch injected) ")));
  return { cwd, [Symbol.dispose]() { rmSync(cwd, { recursive: true, force: true }); } };
}

test("every command asks permission for the exact invocation, including quoted cwd", async () => {
  using f = fixture();
  const requests: (readonly string[])[] = [];
  const bash = bashSession(async argv => {
    requests.push(argv);
    if (requests.length === 3) throw new Error("private host error");
    return requests.length === 1;
  });
  const command = "pwd; printf 'one two' | tr ' ' '-' > out";
  expect(await bash.run({ command }, f.cwd, signal)).toContain(f.cwd);
  expect(requests[0]).toEqual(["/bin/bash", "--noprofile", "--norc", "-c", "cd -- '" +
    f.cwd.replaceAll("'", "'\\''") + "' || exit 1\n" + command]);
  expect(existsSync(join(f.cwd, "injected"))).toBe(false);
  expect(readFileSync(join(f.cwd, "out"), "utf8")).toBe("one-two");
  for (const background of [false, true]) {
    await expect(bash.run({ command: "rm out", background }, f.cwd, signal)).rejects.toThrow("permission denied");
    expect(existsSync(join(f.cwd, "out"))).toBe(true);
  }
  expect(requests).toHaveLength(3);
  await bash.close();
});

test("provider environment stays private, text is bounded and failed commands report diagnostics", async () => {
  using f = fixture();
  const bash = bashSession(async () => true);
  const previous = process.env.WAYFINDER_TEST_SECRET;
  process.env.WAYFINDER_TEST_SECRET = "sensitive";
  try {
    const result = await bash.run({ command: 'printf "%s" "$WAYFINDER_TEST_SECRET"; printf "%020000d" 0 >&2' }, f.cwd, signal);
    expect(result).not.toContain("sensitive");
    expect(result).toContain("[truncated]");
    expect(result.length).toBeLessThan(17_000);
    await expect(bash.run({ command: "echo oops >&2; exit 7", background: true }, f.cwd, signal))
      .rejects.toThrow("Exit 7.\noops");
    await expect(bash.run({ command: "echo sensitive" }, join(f.cwd, "missing"), signal))
      .rejects.toThrow(/^(Could not start Bash\.|Bash failed to start or was interrupted\.)\s*$/);
  } finally {
    if (previous === undefined) delete process.env.WAYFINDER_TEST_SECRET;
    else process.env.WAYFINDER_TEST_SECRET = previous;
    await bash.close();
  }
});

test("cancellation while waiting for permission cannot launch a command", async () => {
  using f = fixture();
  const controller = new AbortController();
  const bash = bashSession(async () => { controller.abort(); return true; });
  await expect(bash.run({ command: "touch unexpected" }, f.cwd, controller.signal)).rejects.toThrow();
  expect(existsSync(join(f.cwd, "unexpected"))).toBe(false);
  await bash.close();
});

test("a launched job belongs to its session after startup and ends on stop or close", async () => {
  using f = fixture();
  const owner = bashSession(async () => true);
  const other = bashSession(async () => true);
  const turn = new AbortController();
  const command = "echo started; exec sleep 10";
  try {
    const [first, second] = await Promise.all([1, 2].map(() => owner.run({ command, background: true }, f.cwd, turn.signal)));
    turn.abort();
    const id = first.split(" ")[2];
    expect(first).toContain("started\n");
    await expect(other.stop(id, signal)).rejects.toThrow("No running");
    await expect(owner.stop(String(process.pid), signal)).rejects.toThrow("No running");
    expect(await owner.stop(id, signal)).toContain(id);
    await expect(owner.stop(id, signal)).rejects.toThrow("No running");
    await owner.close();
    await expect(owner.stop(second.split(" ")[2], signal)).rejects.toThrow("No running");
    await expect(owner.run({ command: "true" }, f.cwd, signal)).rejects.toThrow();
  } finally { await owner.close(); await other.close(); }
});

test("timeout and cancellation during startup kill the entire process group", async () => {
  using f = fixture();
  const bash = bashSession(async () => true, 150);
  // A child left alive would keep the pipes open until after writing the marker.
  const command = "(sleep 0.4; touch unexpected) & wait";
  try {
    await Promise.all([
      expect(bash.run({ command }, f.cwd, signal)).rejects.toThrow("timed out"),
      expect(bash.run({ command, background: true }, f.cwd, AbortSignal.timeout(150))).rejects.toThrow(),
    ]);
    await Bun.sleep(450);
    expect(existsSync(join(f.cwd, "unexpected"))).toBe(false);
  } finally { await bash.close(); }
});
