import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkImports } from "./check-imports.ts";

function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "lib-dag-"));
  try {
    const config = { compilerOptions: { module: "Preserve", paths: { "@lib/*": ["./lib/*"] } } };
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify(config));
    for (const [path, source] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), source);
    }
    return checkImports(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("production library and application imports form a DAG at file and package level", () => {
  expect(checkImports()).toBeGreaterThan(0);
});

test("the context port has no platform imports and its readers stay independent", () => {
  expect(() => fixture({ "lib/context/index.ts": 'import "node:fs";' })).toThrow("Context readers");
  expect(() => fixture({
    "lib/context/web.ts": 'import "./folder";', "lib/context/folder.ts": "",
  })).toThrow("Context readers");
});

test("shared dependencies and test consumers are allowed", () => {
  expect(fixture({
    "lib/a.ts": 'export * from "./b"; export * from "./c";',
    "lib/b.ts": 'import "./common";',
    "lib/c.ts": 'import "./common";',
    "lib/common/index.ts": 'export const value = 1;',
    "lib/a.test.ts": 'import "../examples/demo";',
  })).toBe(4);
});

test("a barrel, path alias and type-only import report the concrete cycle", () => {
  expect(() => fixture({
    "lib/a.ts": 'import type { B } from "@lib/b";',
    "lib/b/index.ts": 'export * from "../a.ts";',
  })).toThrow("File cycle: lib/a.ts -> lib/b/index.ts -> lib/a.ts");
});

test("two packages cannot depend on each other through unrelated files", () => {
  expect(() => fixture({
    "lib/a/start.ts": 'const b = import("../b/end");',
    "lib/a/end.ts": "export {};",
    "lib/b/start.ts": 'const a = require("../a/end");',
    "lib/b/end.ts": "export {};",
  })).toThrow("Package cycle: lib/a -> lib/b -> lib/a");
});

test("the library cannot reach examples, tests or adapters through the core", () => {
  for (const path of ["examples/demo.ts", "lib/demo.test.ts"]) {
    expect(() => fixture({ "lib/a.ts": `import "../${path}";`, [path]: "" })).toThrow("non-library");
  }
  expect(() => fixture({
    "lib/subagents/runtime.ts": 'type Checkout = import("./adapters/git").Checkout;',
    "lib/subagents/adapters/git.ts": "",
  })).toThrow("Only adapters");
  expect(() => fixture({ "lib/subagents/runtime.ts": 'import "xstate";' })).toThrow("self-contained");
});

test("Runshape internals stay private across packages and examples", () => {
  const core = {
    "lib/runshape/core/index.ts": 'export * from "./types";',
    "lib/runshape/core/types.ts": "export type Pin = string;",
  };
  for (const path of ["examples/demo.ts", "lib/runshape/sdk/index.ts", "lib/index.ts"]) {
    expect(() => fixture({ ...core, [path]: 'import type { Pin } from "@lib/runshape/core/types";' }))
      .toThrow("package index.ts");
  }
  expect(fixture({ ...core, "examples/demo.ts": 'import "@lib/runshape/core";' })).toBe(3);
});

test("Runshape adapters stay independent and framework imports stay outside core and SDK", () => {
  for (const [source, dependency] of [
    ["core", "xstate"], ["sdk", "bun:sqlite"], ["pi", "@lib/runshape/sqlite"], ["xstate", "@lib/pi"],
    ["prompts", "node:fs"], ["prompts", "@lib/runshape/sqlite"],
    ["eval", "node:fs"], ["eval", "@lib/runshape/sqlite"],
  ]) {
    expect(() => fixture({
      [`lib/runshape/${source}/index.ts`]: `import "${dependency}";`,
      "lib/runshape/sqlite/index.ts": "",
      "lib/pi.ts": "",
    })).toThrow("Disallowed Runshape dependency");
  }
  expect(() => fixture({
    "lib/pi.ts": 'export * from "./runshape/sqlite";',
    "lib/runshape/sqlite/index.ts": "",
  })).toThrow("Wire Runshape adapters");
});

test("prompt recipes are resolved outside the runtime", () => {
  for (const path of ["lib/runshape/sdk/index.ts", "examples/review/run.ts"]) {
    expect(() => fixture({
      [path]: 'import "@lib/runshape/prompts";',
      "lib/runshape/prompts/index.ts": "",
    })).toThrow("Resolve prompt recipes");
  }
  expect(() => fixture({
    "examples/review/run.ts": 'import "../../scripts/compose.ts";',
    "scripts/compose.ts": "",
  })).toThrow("Resolve prompt recipes");
});

test("unresolved and computed local paths cannot silently hide edges", () => {
  expect(() => fixture({ "lib/a.ts": 'import "./missing";' })).toThrow("cannot resolve");
  expect(() => fixture({ "lib/a.ts": "import(variable);" })).toThrow("literal import path");
});

test("Bun's import.meta.require follows the same boundaries as require", () => {
  expect(() => fixture({
    "wayfinder/application/machine.ts": 'import.meta.require("../adapters/acp.ts");',
    "wayfinder/adapters/acp.ts": "",
  })).toThrow("Disallowed Wayfinder dependency");
  expect(() => fixture({ "lib/a.ts": "import.meta.require(variable);" })).toThrow("literal import path");
});

test("applications can join session adapters through their public entry points", () => {
  const files = {
    "lib/acp/index.ts": 'import "./v2"; import "@agentclientprotocol/sdk"; import "node:stream";',
    "lib/acp/v2.ts": 'import "@agentclientprotocol/sdk/experimental/v2"; import type { Session } from "../agent-session";',
    "lib/pi-rpc/index.ts": 'import "node:child_process"; import "bun"; import type { Session } from "../agent-session";',
    "lib/agent-session.ts": "",
  };
  expect(fixture({ ...files, "examples/demo.ts": 'import "@lib/acp"; import "@lib/pi-rpc";' })).toBe(5);
  expect(() => fixture({ ...files, "examples/demo.ts": 'import "@lib/acp/v2";' })).toThrow("adapter index.ts");
  for (const [path, dependency] of [
    ["lib/acp/index.ts", "@lib/pi-rpc"], ["lib/pi-rpc/index.ts", "@lib/acp"], ["lib/pi.ts", "@lib/acp"],
  ]) {
    expect(() => fixture({ ...files, [path]: `export * from "${dependency}";` })).toThrow("Wire session adapters");
  }
});

test("session contracts stay pure and each adapter owns only its protocol", () => {
  for (const [path, dependency] of [
    ["agent-session.ts", "node:fs"], ["agent-session.ts", "@lib/pi"],
    ["acp/child.ts", "@earendil-works/pi-coding-agent"], ["acp/index.ts", "@lib/pi"],
    ["pi-rpc/index.ts", "@agentclientprotocol/sdk"], ["pi-rpc/process.ts", "xstate"],
  ]) {
    expect(() => fixture({
      [`lib/${path}`]: `import type { T } from "${dependency}";`, "lib/pi.ts": "",
    })).toThrow("Disallowed session dependency");
  }
});

test("Wayfinder can wire independent adapters and a release around the application ports", () => {
  expect(fixture({
    "wayfinder/cli.ts": 'import "./compose"; import "./adapters/acp";',
    "wayfinder/compose.ts": 'import "./release"; import "./adapters/git"; import "./adapters/pi";',
    "wayfinder/release.ts": 'import "@lib/runshape/sdk"; import "./application/ports"; import "node:fs";',
    "wayfinder/adapters/acp.ts": 'import "../application/ports"; import "./acp/proposal";',
    "wayfinder/adapters/acp/proposal.ts": 'import "../../application/ports";',
    "wayfinder/adapters/pi.ts": 'import "./check"; import "@lib/index";',
    "wayfinder/adapters/git.ts": 'import "./check"; import "../domain/contracts";',
    "wayfinder/adapters/check.ts": 'import "node:child_process";',
    "wayfinder/application/ports.ts": 'import "xstate"; import "../domain/contracts";',
    "wayfinder/domain/contracts.ts": 'import "@earendil-works/pi-schema";',
    "wayfinder/domain/example.test.ts": 'import "../compose";',
    "wayfinder/test/project.ts": 'import "../compose";',
    "lib/runshape/sdk/index.ts": "",
    "lib/index.ts": "",
  })).toBe(12);
});

test("Wayfinder keeps domain, application, release and adapters separated", () => {
  for (const [source, dependency] of [
    ["domain/spec", "xstate"], ["domain/spec", "../application/ports"],
    ["application/ports", "node:fs"], ["application/ports", "@lib/index"],
    ["application/ports", "../adapters/git"], ["application/ports", "../compose"],
    ["adapters/store", "./git"], ["adapters/store", "../compose"],
    ["adapters/acp/proposal", "../git"], ["adapters/git", "./acp/proposal"],
    ["release", "./adapters/git"], ["release", "bun:sqlite"],
    ["helper", "./adapters/git"], ["compose", "./test/fixture"], ["cli", "../examples/demo"],
  ]) {
    expect(() => fixture({
      "lib/index.ts": "", "examples/demo.ts": "",
      "wayfinder/application/ports.ts": "", "wayfinder/compose.ts": "",
      "wayfinder/adapters/git.ts": "", "wayfinder/test/fixture.ts": "",
      "wayfinder/adapters/acp/proposal.ts": "",
      [`wayfinder/${source}.ts`]: `import type { T } from "${dependency}";`,
    })).toThrow("Disallowed Wayfinder dependency");
  }
});

test("Wayfinder cannot pull in another application through an adapter", () => {
  expect(() => fixture({
    "wayfinder/adapters/acp.ts": 'import "../../other-app/entry";',
    "other-app/entry.ts": "",
  })).toThrow("Disallowed Wayfinder dependency");
});

test("Wayfinder stays private to its own application", () => {
  for (const path of ["lib/index.ts", "examples/demo.ts"]) {
    expect(() => fixture({ [path]: 'import "../wayfinder/compose";', "wayfinder/compose.ts": "" }))
      .toThrow("Wayfinder is private");
  }
});
