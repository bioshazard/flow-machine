import { expect, test } from "bun:test";
import { AccessDenied, lookup } from "./index.ts";
import { t3Sources } from "./t3.ts";

const signal = new AbortController().signal;
const issue = {
  key: "4", title: "Publish the workflow", url: "https://forgejo.example/team/site/issues/4", state: { name: "Open" },
  body: "Support mobile users.\nAuthorization: Bearer private", projectId: "private",
  comments: ["oldest", "one", "two", "three", "password=private", "latest"].map(body => ({ body, author: "private" })),
};
const pr = {
  number: 7, title: "Support mobile users", url: "https://forgejo.example/team/site/pulls/7", state: "open",
  body: "Show the current revision.", checks: { passed: 2, pending: 1, failed: ["mobile"], incomplete: true },
  diff: { patch: "private" },
};

test("T3 lookups use the current project's issues and PRs and publish only evidence actually read", async () => {
  const calls: unknown[] = [];
  const sources = t3Sources(async (tool, args, stop) => {
    expect(stop).toBe(signal);
    calls.push([tool, args]);
    return { list_issues: { issues: [issue] }, read_issue: issue, pull_request_list: { pullRequests: [pr] }, pull_request_read: pr }[tool];
  });
  const reader = lookup(sources, signal);
  expect(await reader.search("t3-issues", " workflow ")).toEqual([{ ref: "issue:4", title: issue.title }]);
  expect(await reader.search("t3-prs", "")).toEqual([{ ref: "pr:7", title: pr.title }]);
  expect(reader.references()).toEqual([]);
  const details = await reader.read("t3-issues", "issue:4");
  for (const label of [issue.url, issue.title, "Open", "Support mobile", "oldest", "latest"]) {
    expect(details).toContain(label);
  }
  expect(details).not.toMatch(/private|earlier comments omitted/);
  const summary = await reader.read("t3-prs", "pr:7");
  for (const label of [pr.url, pr.title, pr.body, pr.state, "2 passed", "1 pending", "1 failed", "incomplete", "mobile"]) {
    expect(summary).toContain(label);
  }
  expect(summary).not.toContain("private");
  expect(reader.references()).toEqual(["issue:4", "pr:7"]);
  expect(calls).toEqual([
    ["list_issues", { query: "workflow", limit: 20, state: "all" }],
    ["pull_request_list", { limit: 20, state: "all" }],
    ["read_issue", { key: "4" }],
    ["pull_request_read", { number: 7, include: ["body", "checks"] }],
  ]);
});

test("recent lists establish evidence even when there are no results", async () => {
  const sources = t3Sources(async (tool, args) => {
    expect(args).toEqual({ limit: 20, state: "all" });
    return tool === "list_issues"
      ? { issues: [], errors: [], nextCursors: {} }
      : { pullRequests: [], truncated: false, nextCursor: null };
  });
  const reader = lookup(sources, signal);
  expect(await reader.read("t3-issues", "issue:recent")).toBe("No issues found across all states.");
  expect(await reader.read("t3-prs", "pr:recent")).toBe("No pull requests found across all states.");
  expect(reader.references()).toEqual(["issue:recent", "pr:recent"]);
});

test("recent lists identify partial results and include only bounded, redacted titles and refs", async () => {
  const [issues, prs] = t3Sources(async tool => tool === "list_issues"
    ? { issues: [issue], errors: [], nextCursors: { project: "private" } }
    : { pullRequests: Array(22).fill({ ...pr, title: "token=private" }), truncated: false, nextCursor: null });
  const summary = await issues.read("issue:recent", signal);
  expect(summary).toContain("partial list");
  expect(summary).toContain("issue:4 · " + issue.title);
  expect(summary).not.toContain("private");
  const recent = await prs.read("pr:recent", signal);
  expect(recent).toContain("partial list");
  expect(recent.match(/pr:7 · \[credential omitted\]/g)).toHaveLength(20);
  expect(recent).not.toContain("private");
});

test("incomplete or malformed responses cannot establish an empty list", async () => {
  for (const response of [{ issues: [] }, { issues: [], errors: [{}], nextCursors: {} },
    { issues: [], errors: [], nextCursors: { project: "more" } }, { pullRequests: [] },
    { pullRequests: [], truncated: true, nextCursor: null }, { pullRequests: [], truncated: false, nextCursor: "more" }]) {
    const reader = lookup(t3Sources(async () => response), signal);
    if ("issues" in response) await expect(reader.read("t3-issues", "issue:recent")).rejects.toThrow();
    else await expect(reader.read("t3-prs", "pr:recent")).rejects.toThrow();
    expect(reader.references()).toEqual([]);
  }
});

test("no caller-supplied project, URL, repository, malformed ID or cancelled request reaches T3", async () => {
  let calls = 0;
  const [issues, prs] = t3Sources(async () => { calls++; });
  for (const ref of [issue.url, "issue:team/app#4", "issue:4?projectId=id", "issue:0", "pr:4"]) {
    await expect(issues.read(ref, signal)).rejects.toThrow("Invalid T3 project reference");
  }
  for (const ref of [pr.url, "pr:7/merge", "pr:1e3", "pr:0", "pr:9007199254740992", "issue:7"]) {
    await expect(prs.read(ref, signal)).rejects.toThrow("Invalid T3 project reference");
  }
  await expect(issues.search!("x".repeat(513), signal)).rejects.toThrow("Shorten");
  await expect(prs.read("pr:7", AbortSignal.abort(Error("stop")))).rejects.toThrow("stop");
  expect(calls).toBe(0);
});

test("issue searches support tracker keys and limit the evidence returned to the scout", async () => {
  const jira = { ...issue, title: "token=private", key: "APP-4", body: "x".repeat(50_000) };
  const [issues] = t3Sources(async tool => tool === "list_issues" ? { issues: Array(25).fill(jira) } : jira);
  const list = await issues.search!("", signal);
  expect(list).toHaveLength(20);
  expect(list[0]).toEqual({ ref: "issue:APP-4", title: "[credential omitted]" });
  const reader = lookup([issues], signal);
  const content = await reader.read(issues.id, list[0].ref);
  expect(content).toContain("next offset 2000");
  expect(content.length).toBeLessThan(2_100);
  expect(await reader.read(issues.id, list[0].ref, { offset: 50_000 })).toContain("Comment · latest");
});

test("mismatched replies, unsafe links and connector failures yield no evidence or private diagnostics", async () => {
  for (const response of [{ ...issue, key: "5" }, { ...issue, url: "https://private@host.example/" }, null]) {
    const reader = lookup(t3Sources(async () => response), signal);
    await expect(reader.read("t3-issues", "issue:4")).rejects.toThrow("Unexpected T3");
    expect(reader.references()).toEqual([]);
  }
  const [broken] = t3Sources(async () => { throw Error("private"); });
  await expect(broken.search!("", signal)).rejects.toThrow(/^T3 project lookup failed. Check the current project's connector and permissions\.$/);
  const [partial] = t3Sources(async () => ({ issues: [], errors: [{ message: "private" }] }));
  await expect(partial.search!("", signal)).rejects.toThrow(/^T3 issue search incomplete\.$/);
  const [denied] = t3Sources(async () => { throw new AccessDenied("private"); });
  await expect(denied.read("issue:4", signal)).rejects.toThrow(AccessDenied);
});
