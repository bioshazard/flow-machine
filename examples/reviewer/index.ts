import { resolve } from "node:path";
import { compile } from "@earendil-works/pi-schema";
import { createCodex } from "../../lib/index.ts";
import { assertContextPolicy, contextPolicyOf, type Harness } from "../../lib/runshape/core/index.ts";
import { executePi } from "../../lib/runshape/pi/index.ts";
import { bindHarness, type Session } from "../../lib/runshape/sdk/index.ts";
import { contract } from "../shared/source.ts";
import { isTextPatch, requireEvidence, reviewInput, validReviewInput, verdict, type ReviewInput } from "./contract.ts";
import { reviewerPrompt } from "./prompt.ts";

const review = contract(reviewInput, verdict, resolve(import.meta.dir, "contract.ts"));
export const reviewSlot = { input: review.input, result: review.result };

export function reviewerHarness(model?: string): Harness {
  return {
    ...review, model: model || process.env.PI_REVIEWER_MODEL || process.env.PI_MODEL || "gpt-6.2-sol",
    instructions: reviewerPrompt, skills: [], tools: [], context: "fresh", delegates: [],
    limits: { wallMs: 90_000, tokens: 32_000, toolCalls: 0 },
  };
}

export function assertReviewer(h: Harness) {
  assertContextPolicy(contextPolicyOf(h), { inheritance: "fresh", projection: [] });
  if (h.resources !== undefined || h.gate !== review.gate || h.output !== review.output || typeof h.model !== "string" ||
      h.delegates.length || h.tools.length || h.limits.toolCalls !== 0 || h.skillCatalog) {
    throw new Error("Unsupported review contract or capability.");
  }
}

export class ReviewFailure extends Error {
  constructor(readonly status: "failed" | "cancelled" | "exhausted", message: string) { super(message); }
}

const check = compile(verdict).check;
export function reviewer(connect = createCodex, usage?: (tokens: number) => void) {
  const invoke = bindHarness("review", {
    contract: review, input: validReviewInput, output: check, result: check,
    async execute(h, hooks, input) {
      return { output: await executePi(h, hooks, { connect, input, schema: verdict, usage }) };
    },
    gate: requireEvidence,
  });
  async function reviewPatch(session: Session, input: ReviewInput, signal: AbortSignal) {
    const receipt = await invoke(session, input, signal);
    if (receipt.status !== "completed") throw new ReviewFailure(receipt.status, receipt.reason);
    return receipt.value;
  }
  return { binding: invoke, reviewPatch };
}

export function patchText(patch: Buffer) {
  const text = patch.toString("utf8");
  if (!isTextPatch(text) || !Buffer.from(text).equals(patch)) {
    throw new Error("Patch requires manual review (empty, binary or over 64 KB).");
  }
  return text;
}
