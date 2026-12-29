# @bioshazard/pi-acp

Run your project's Pi launcher inside an Agent Client Protocol (ACP) client such as T3 Code. Pi keeps its own extensions, tools and session files. Opening a session starts a child process. Closing it shuts the process down. There is no separate server to run.

## Run the CLI

Use Node 22+ or the version your launcher requires. From the Flow Machine repository root, build the bridge as a local archive. This package is private and requires no registry account.

```sh
bun install --frozen-lockfile
(cd examples/pi-acp && npm pack --offline)
```

Install and configure Pi in your project first. In a trusted checkout with `pi` on PATH, point npm at the archive printed by `npm pack`.

```sh
npx --yes --package=/path/to/bioshazard-pi-acp-0.34.0.tgz pi-acp --cwd "$PWD" -- pi
```

The executable name is `pi-acp`. Always specify the archive or the scoped package. The unscoped npm name belongs to a different project.

Everything after `--` is an executable and its literal arguments. For example, replace `pi` with `node workshop/scripts/pi.ts --exercise 04.1 --role a`. The bridge supplies `--mode rpc --session-id <uuid>`. Use a launcher that passes these flags through and reserves stdout for Pi RPC. Send diagnostics to stderr.

## Give a project its own entry point

Install the archive as a dependency and save this file as `acp.mjs` at the project root. Adjust the launcher path and arguments for your project.

```js
import { servePiAcp } from "@bioshazard/pi-acp";

await servePiAcp({
  cwd: import.meta.dirname,
  command: [process.execPath, "workshop/scripts/pi.ts", "--exercise", "04.1", "--role", "a"],
});
```

In [T3 Code](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-acp.md), add a local ACP command. Set the executable to the absolute Node path and the first argument to the absolute path to `acp.mjs`. Open the configured checkout in T3. Each ACP thread uses its own Pi session ID. Resume the thread to reopen a saved conversation.

Pi can load executable extensions and run commands with the host account's permissions. Review project trust first. The bridge checks the real checkout path before starting an interactive session. T3's provider probe can list models from its service directory with automatic extension discovery disabled. It cannot submit prompts.

## Bring another agent

`servePiAcp` connects two independent adapters. `piRpc({ command })` creates a session backend. `serve(backend)` exposes a backend over stdin and stdout with ACP v1 and v2 support. For other streams use `createAgent(backend).connect(stream)`. The package exports the TypeScript contracts `Backend`, `Session`, `Prompt` and `Activity`.

## Check the bridge

Run `bun test ./scripts/pi-acp-package.test.ts` from the repository root. It builds the archive, checks the license and starts the library and CLI over Node stdio.

The [Ratstack workshop test](../../scripts/workshop-acp.test.ts) is optional. It requires Node 24.18+ and a separate, trusted Reconcile checkout with dependencies installed. Set `RECONCILE_WORKSHOP` to its absolute path and run `bun test ./scripts/workshop-acp.test.ts`. The test runs the workshop launcher in a disposable clone with a scripted local model. It closes Pi during a wait and checks that the result arrives after resume without a new prompt.

## Compatibility

- Tested with [Pi RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md) 1.5.2. The bridge relies on prompt disposition, `agent_settled` and `--session-id`.
- Select and confirm dialogs require client form support. Free-text editor dialogs are cancelled. Terminal widgets stay in Pi's terminal UI.
- History replay covers visible user and assistant content. Live tool activity and idle replies travel over ACP. Clients decide how to display them.
