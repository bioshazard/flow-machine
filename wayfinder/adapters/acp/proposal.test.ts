import { expect, test } from "bun:test";
import { previewBody } from "./proposal.ts";

test("the overview shows the first prose paragraph without markup or later sections", () => {
  const body = "## Problem Statement\n\nCustomers must contact **support**\nto [cancel](https://example.org).\n\n## Solution\n\nAdd a button.";
  expect(previewBody(body)).toBe("Customers must contact support to cancel.");
  expect(previewBody("## What to build\n\nCancel renewal.\n- [ ] Check billing")).toBe("Cancel renewal.");
  expect(previewBody("**What to build:** Cancel renewal.")).toBe("Cancel renewal.");
});

test("a heading, checklist or code block alone supplies no excerpt", () => {
  expect(previewBody("# Task\n\n- [ ] Confirm\n\n```sh\nrun\n```")).toBe("");
});

test("long paragraphs end at a word boundary with an ellipsis", () => {
  const excerpt = previewBody("Keep paid access. ".repeat(30));
  expect(excerpt.length).toBeLessThanOrEqual(300);
  expect(excerpt).toMatch(/(Keep|paid|access\.)…$/);
  expect(previewBody("x".repeat(298) + "😀😀")).toBe("x".repeat(298) + "…");
});
