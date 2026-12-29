import { arr, bool, compile, int, obj, oneOf, str, type Static } from "@earendil-works/pi-schema";

export const itemSchema = obj({ id: int(), title: str(), criteria: arr(str(), { minItems: 1 }) });
export const reviewInput = obj({ item: itemSchema, diff: str({ minLength: 1 }) });
export const verdict = obj({
  decision: oneOf(["approve", "changes_requested"]), summary: str({ minLength: 1 }),
  checks: arr(obj({ met: bool(), evidence: str({ minLength: 1 }) })),
});
export type Item = Static<typeof itemSchema>;
export type ReviewInput = Static<typeof reviewInput>;
export type Review = Static<typeof verdict>;

export function isTextPatch(diff: string) {
  return Buffer.byteLength(diff) <= 64_000 && !!diff.trim() && !diff.includes("\0") &&
    !diff.includes("GIT binary patch") && !/^Binary files .* differ$/m.test(diff);
}

const check = compile(reviewInput).check;
export function validReviewInput(value: unknown): value is ReviewInput {
  return check(value) && isTextPatch(value.diff);
}

export function accepted({ item, review }: { item: Item; review?: Review }) {
  return review?.decision === "approve" && !!review.summary.trim() &&
    review.checks.length === item.criteria.length && review.checks.every(c => c.met && c.evidence.trim());
}

export function requireEvidence(review: Review, _: readonly string[], { item }: ReviewInput): Review {
  return accepted({ item, review }) ? review : { ...review, decision: "changes_requested" };
}
