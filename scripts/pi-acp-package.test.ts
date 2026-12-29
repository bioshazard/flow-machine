import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the packed Pi ACP library and CLI both serve ACP over plain Node stdio", () => {
  const root = join(import.meta.dir, "..");
  const cwd = mkdtempSync(join(tmpdir(), "pi-acp-consumer-"));
  try {
    // Build without a previous dist or concurrent writes to the developer's checkout.
    const build = join(cwd, "build");
    for (const path of ["package.json", "tsconfig.json", "examples/pi-acp", "lib/acp", "lib/pi-rpc", "lib/agent-session.ts"]) {
      cpSync(join(root, path), join(build, path), { recursive: true, filter: p => !/(dist|node_modules)$/.test(p) });
    }
    symlinkSync(join(root, "node_modules"), join(build, "node_modules"));
    const name = execFileSync("npm", ["pack", "--offline", "--silent", "--pack-destination", cwd],
      { cwd: join(build, "examples/pi-acp"), encoding: "utf8" }).trim();

    // Install only the archive and its one runtime dependency, entirely offline.
    const pkg = join(cwd, "node_modules/@bioshazard/pi-acp");
    mkdirSync(pkg, { recursive: true });
    execFileSync("tar", ["-xzf", join(cwd, name), "--strip-components=1", "-C", pkg]);
    symlinkSync(join(root, "node_modules/@agentclientprotocol"), join(cwd, "node_modules/@agentclientprotocol"));
    const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
    expect(manifest.license).toBe("MIT");
    expect(readFileSync(join(pkg, "LICENSE"), "utf8")).toBe(readFileSync(join(root, "LICENSE"), "utf8"));
    expect(Object.keys(manifest.dependencies)).toEqual(["@agentclientprotocol/sdk"]);
    expect(existsSync(join(pkg, manifest.exports["."].types))).toBe(true);
    const cli = join(pkg, manifest.bin["pi-acp"]);
    expect(readFileSync(cli, "utf8")).toStartWith("#!/usr/bin/env node");

    const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: 1, clientCapabilities: {} } }) + "\n";
    const script = `import { servePiAcp, createAgent, piRpc, serve } from "@bioshazard/pi-acp";
      await servePiAcp({ cwd: process.cwd(), command: ["./unused"] });`;
    for (const args of [[cli, "--cwd", cwd, "--", "./unused"], ["--input-type=module", "--eval", script]]) {
      const output = execFileSync("node", args, { cwd, input, timeout: 5_000, encoding: "utf8" });
      expect(JSON.parse(output)).toMatchObject({ id: 1, result: { protocolVersion: 1 } });
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}, 30_000);
