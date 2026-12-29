import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { friendlyName } from "../../lib/names.ts";
import { checkpoint, sqliteAliases } from "../adapters/sqlite.ts";
import { release } from "../release.ts";
import { project } from "./subscriptions.ts";

test("two connected efforts keep colliding names distinct across reconnects", () => {
  using p = project();
  const host = release("local", () => []);
  const sizes = { large: "large", medium: "medium", small: "small" };
  const open = (id: string) => checkpoint(p.dir, id, host, "workflow", sizes, ["true"])!;
  const a = "sha256:" + "31".padStart(64, "0");
  const b = "sha256:" + "54".padStart(64, "0");
  expect(friendlyName(a)).toBe(friendlyName(b));

  const first = open("first");
  const second = open("second");
  const left = first.aliases.name(a);
  const right = second.aliases.name(b);
  expect(left).toBe(friendlyName(a));
  expect(right).toMatch(/^[a-z]+-[a-z]+$/);
  expect(right).not.toBe(left);
  expect(first.aliases.resolve(right)).toBe(b);
  expect(second.aliases.name(a)).toBe(left);
  first.close();
  second.close();

  const resumed = open("first");
  expect(resumed.aliases.name(b)).toBe(right);
  expect(resumed.aliases.resolve(left)).toBe(a);
  expect(resumed.aliases.resolve(right)).toBe(b);
  expect(resumed.aliases.resolve(left.toUpperCase())).toBeUndefined();
  expect(resumed.aliases.resolve(a)).toBeUndefined();
  resumed.close();
});

test("more IDs than word pairs get stable distinct names in the same project", () => {
  using db = new Database(":memory:");
  const aliases = sqliteAliases(db);
  const keys = Array.from({ length: 4097 }, (_, i) => "ticket:" + i);
  const names = keys.map(aliases.name);
  expect(new Set(names).size).toBe(keys.length);
  const index = names.findIndex(name => /-\d+$/.test(name));
  expect(index).toBeGreaterThanOrEqual(0);
  expect(aliases.name(keys[index])).toBe(names[index]);
  expect(aliases.resolve(names[index])).toBe(keys[index]);
  using other = new Database(":memory:");
  expect(sqliteAliases(other).resolve(names[index])).toBeUndefined();
});
