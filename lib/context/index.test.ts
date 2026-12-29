import { expect, test } from "bun:test";
import { catalog, lookup } from "./index.ts";
import { resources } from "./mcp.ts";

test("only approved MCP resources read successfully in this invocation count as evidence", async () => {
  const signal = new AbortController().signal;
  const calls: string[] = [];
  const source = resources("handbook", [{ ref: "docs://policies", title: "Policies" }], async ({ uri }, options) => {
    expect(options.signal).toBe(signal);
    calls.push(uri);
    return { contents: [{ uri, text: "Policy" }, { uri: "docs://other", text: "Private" }] };
  });
  expect(() => catalog([source, source])).toThrow("distinct");
  const a = lookup([source], signal);
  expect(await a.search("handbook", "pol")).toHaveLength(1);
  await expect(a.read("handbook", "docs://other")).rejects.toThrow();
  await expect(a.read("unknown", "docs://policies")).rejects.toThrow();
  expect(a.references()).toEqual([]);
  expect(await a.read("handbook", "docs://policies")).toBe("Policy");
  expect(calls).toEqual(["docs://policies"]);
  expect(a.references()).toEqual(calls);
  expect(lookup([source], signal).references()).toEqual([]);
});

test("an excerpt can reach beyond the old 32k cutoff without copying the whole page into the conversation", async () => {
  const intro = "a".repeat(1999);
  const body = intro + "🌱" + "Other documentation. ".repeat(1800) + "Plan [A+B] costs £5.";
  let fetches = 0;
  const source = { id: "docs", description: "Pricing", async read() { fetches++; return body; } };
  const reader = lookup([source], new AbortController().signal);
  const [first, quote] = await Promise.all([
    reader.read("docs", "guide"),
    reader.read("docs", "guide", { find: "[a+b]" }),
  ]);
  expect(first).toBe("[Excerpt at offset 0, next offset 1999]\n" + intro);
  expect(quote).toContain("Plan [A+B] costs £5.");
  expect(quote.length).toBeLessThan(500);
  const next = await reader.read("docs", "guide", { offset: 1999 });
  expect(next).toContain("\n🌱Other documentation.");
  expect(next.length).toBeLessThan(2100);
  expect(reader.references()).toEqual(["guide"]);
  expect(fetches).toBe(1);
});

test("a missing passage does not establish evidence and cached pages stay scoped to one source and run", async () => {
  const controller = new AbortController();
  const sources = ["docs", "issues"].map(id => ({ id, description: id, async read() { return id; } }));
  const reader = lookup(sources, controller.signal);
  expect(await reader.read("docs", "same", { find: ".*" })).toContain("No matching passage");
  expect(await reader.read("docs", "same", { offset: 10 })).toContain("No text");
  await expect(reader.read("docs", "same", { offset: -1 })).rejects.toThrow();
  expect(reader.references()).toEqual([]);
  expect(await reader.read("issues", "same")).toBe("issues");
  expect(await reader.read("docs", "same")).toBe("docs");
  controller.abort(new Error("cancelled"));
  await expect(reader.read("docs", "same")).rejects.toThrow("cancelled");
  const fresh = lookup([{ ...sources[0], async read() { return "new"; } }], new AbortController().signal);
  expect(await fresh.read("docs", "same")).toBe("new");
});

test("long and focused reads share one fetch and preserve Unicode at the requested boundary", async () => {
  const first = "a".repeat(11_999);
  const rest = "🌱" + "b".repeat(7_000) + "End of guide.";
  let calls = 0;
  const reader = lookup([{ id: "docs", description: "Manual", async read() {
    calls++;
    return first + rest;
  } }], new AbortController().signal);
  for (const limit of [1_999, 2_000.5, 12_001, NaN]) {
    await expect(reader.read("docs", "guide", { limit })).rejects.toThrow("Invalid passage");
  }
  expect(calls).toBe(0);
  expect(reader.references()).toEqual([]);
  const [page, quote] = await Promise.all([
    reader.read("docs", "guide", { limit: 12_000 }),
    reader.read("docs", "guide", { find: "end of guide", limit: 4_000 }),
  ]);
  expect(page).toBe("[Excerpt at offset 0, next offset 11999]\n" + first);
  expect(quote).toEndWith("End of guide.");
  expect(quote.length).toBeLessThan(500);
  expect(await reader.read("docs", "guide", { limit: 12_000, offset: 11999 }))
    .toBe("[Excerpt at offset 11999, end of source]\n" + rest);
  expect(reader.references()).toEqual(["guide"]);
  expect(calls).toBe(1);
});

test("rejected pages never expose a seemingly safe excerpt or poison a retry", async () => {
  let calls = 0;
  const source = { id: "docs", description: "Pages", async read() {
    return calls++ ? "safe" : "safe".repeat(4000) + "-----BEGIN PRIVATE KEY-----";
  } };
  const reader = lookup([source], new AbortController().signal);
  await expect(reader.read("docs", "ref", { find: "safe" })).rejects.toThrow("Unavailable");
  expect(reader.references()).toEqual([]);
  expect(await reader.read("docs", "ref")).toBe("safe");
});
