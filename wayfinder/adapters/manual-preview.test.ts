import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { preview } from "./manual-preview.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "manual-preview-"));
  const cwd = join(root, "project");
  const directory = join(root, "personal skill");
  const helper = join(directory, "scripts/preview.py");
  mkdirSync(cwd);
  mkdirSync(join(directory, "scripts"), { recursive: true });
  writeFileSync(helper, `import os, sys
assert sys.flags.isolated and os.getcwd() not in sys.path
if sys.argv[1] == "list":
    print("taken  https://example.invalid/  127.0.0.1:3000  Authelia  running")
elif "fail" in sys.argv:
    raise SystemExit("private host details")
elif "offline" in sys.argv:
    raise SystemExit("Local HTTP check returned no response. Check port and allowed hosts.")
elif "large" in sys.argv:
    print("x" * 20000)
else:
    print(" ".join(sys.argv[1:]))
`);
  const commands: string[][] = [];
  const options = {
    cwd, directory, signal: new AbortController().signal,
    authorize: async (argv: readonly string[]) => { commands.push([...argv]); return true; },
  };
  return { options, helper, commands, [Symbol.dispose]() { rmSync(root, { recursive: true, force: true }); } };
}

test("only explicit preview commands run the isolated host helper with exact authorization", async () => {
  using f = fixture();
  for (const args of ["", "share this", "status ../app", "status app;ls", "expose app", "expose app 3001 --open",
    "expose app 80", "remove app 7400", "expose app 65536"]) {
    expect(await preview(args, { ...f.options, choose: async () => "expose" })).toStartWith("Use ");
  }
  expect(await preview("list", { ...f.options, authorize: undefined })).toContain("not authorized");
  expect(f.commands).toHaveLength(0);
  expect(await preview("status my-app", f.options)).toBe("status my-app");
  expect(isAbsolute(f.commands[0][0])).toBe(true);
  expect(f.commands[0].slice(1)).toEqual(["-I", f.helper, "status", "my-app"]);
});

test("preview changes require a matching human choice and command permission", async () => {
  using f = fixture();
  const remove = "remove app 3010";
  expect(await preview(remove, f.options)).toContain("No preview changed");
  expect(await preview(remove, { ...f.options, choose: async () => undefined })).toContain("No preview changed");
  expect(f.commands).toHaveLength(0);
  const confirm = { ...f.options, choose: async () => "remove" };
  expect(await preview(remove, { ...confirm, authorize: async () => false })).toContain("not authorized");
  expect(await preview(remove, confirm)).toBe(remove);
});

test("expose checks existing previews before confirming the specific protected route", async () => {
  using f = fixture();
  const questions: string[] = [];
  const options = { ...f.options, choose: async (question: string) => { questions.push(question); return "expose"; } };
  expect(await preview("expose taken 3010", options)).toContain("already in use");
  expect(await preview("expose app 3000", options)).toContain("already in use");
  expect(questions).toHaveLength(0);
  expect(await preview("expose app 3010", options)).toBe("expose app 3010");
  expect(questions[0]).toContain("127.0.0.1:3010");
  expect(f.commands.map(argv => argv.slice(3))).toEqual([["list"], ["list"], ["list"], ["expose", "app", "3010"]]);
});

test("helper failures and oversized responses do not leak to the thread", async () => {
  using f = fixture();
  const error = await preview("expose fail 3010", { ...f.options, choose: async () => "expose" });
  expect(error).toContain("127.0.0.1:3010");
  expect(error).not.toContain("private host details");
  expect(await preview("expose offline 3010", { ...f.options, choose: async () => "expose" }))
    .toContain("No HTTP response on 127.0.0.1:3010");
  expect(await preview("status large", f.options)).toContain("failed");
});

test("this proposes the verified loopback port and never guesses or requests anonymous access", async () => {
  using f = fixture();
  const options = { ...f.options, choose: async () => "expose" };
  expect(await preview("this", options)).toContain("/verify");
  expect(await preview("this", { ...options, verifiedOrigin: "https://example.org:3009" })).toContain("/verify");
  const verified = { ...options, verifiedOrigin: "http://localhost:3009" };
  expect(await preview("this --open", verified)).toStartWith("Use ");
  expect(f.commands).toHaveLength(0);
  expect(await preview("this so I can try it on my phone", verified)).toBe("expose project 3009");
});
