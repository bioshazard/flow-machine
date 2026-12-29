#!/usr/bin/env node
import { servePiAcp } from "./index.ts";

const usage = "Usage: pi-acp --cwd <trusted checkout> -- <pi executable or launcher> [args...]";
const [flag, path, separator, ...command] = process.argv.slice(2);
if (flag === "--help") {
  console.log(usage);
} else if (flag !== "--cwd" || !path || separator !== "--" || !command.length) {
  console.error(usage);
  process.exitCode = 2;
} else {
  await servePiAcp({ cwd: path, command });
}
