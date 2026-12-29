import { arr, obj, str } from "@earendil-works/pi-schema";
import { createCodex } from "../../lib/index.ts";
import { createSubagents } from "../../lib/subagents/index.ts";
import { repositoryTools } from "../../lib/subagents/adapters/files.ts";
import { gitWorkspaces, type Checkout } from "../../lib/subagents/adapters/git.ts";
import { piExecutor, type PiProfile } from "../../lib/subagents/adapters/pi.ts";

const report = obj({ summary: str(), files: arr(str()) });
export const profiles = {
  scout: {
    description: "Map relevant files and behavior. Read only.",
    systemPrompt: "Investigate the task using the repository tools. Cite only files you inspected.",
    tools: repositoryTools,
    outputSchema: report,
  },
  reviewer: {
    description: "Review code for correctness and missing tests. Read only.",
    systemPrompt: "Review the requested code. Report specific problems, evidence and remaining uncertainty.",
    tools: repositoryTools,
    outputSchema: report,
  },
  worker: {
    description: "Implement changes in an isolated Git worktree and return a patch.",
    systemPrompt: "Make the requested edits with the file tools. Run the whitespace check. Report changes and any unverified assumptions.",
    writes: true,
    tools: (workspace: Checkout) => repositoryTools(workspace, {
      write: true, checks: { whitespace: ["git", "diff", "--check"] },
    }),
    outputSchema: report,
  },
} satisfies Record<string, PiProfile<Checkout>>;

// Composition root. Only this example chooses Git, Pi Codex and these profiles.
export function team(repo: string, usage?: Parameters<typeof piExecutor<Checkout>>[1]) {
  return createSubagents({
    profiles,
    workspaces: gitWorkspaces({ repo }),
    execute: piExecutor<Checkout>(createCodex, usage),
    maxConcurrent: 3,
  });
}
