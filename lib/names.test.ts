import { expect, test } from "bun:test";
import { friendlyName } from "./names.ts";

test("display names stay stable across calls and releases", () => {
  const id = "sha256:" + "a".repeat(64);
  expect(friendlyName(id)).toBe("joyful-bee");
  expect(friendlyName("7951")).toBe("creeping-jellyfish");
  expect(friendlyName(id)).toBe("joyful-bee");
});

test("names use two lowercase words from distinct 64-word lists", () => {
  const names = Array.from({ length: 1024 }, (_, i) => friendlyName(String(i)));
  expect(names.every(name => /^[a-z]+-[a-z]+$/.test(name))).toBe(true);
  expect(new Set(names.map(name => name.split("-")[0])).size).toBe(64);
  expect(new Set(names.map(name => name.split("-")[1])).size).toBe(64);
});
