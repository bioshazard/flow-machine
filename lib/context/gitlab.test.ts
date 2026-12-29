import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitlab, sessionGitlab } from "./gitlab.ts";

const project = "team/group/site";
const ref = "https://gitlab.com/" + project + "/-/issues/9";
const issue = JSON.stringify({ iid: 9, web_url: ref, title: "Tunnel", description: "Keep it private.", author: "private metadata" });
const sensitive = JSON.stringify({ iid: 90, web_url: ref + "0", title: "token=example",
  description: 'Use a tunnel.\n"password": "example"\nSERVICE_API_KEY=example\nAuthorization: Bearer example\nDone.' });
const endpoint = "projects/team%2Fgroup%2Fsite/issues";

test("the scout can list, search and read only the configured project's issues through glab GET", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gitlab-reader-"));
  const { PATH, GITLAB_HOST } = process.env;
  try {
    writeFileSync(join(dir, "glab"), `#!/bin/sh
set -eu
test "$#" -eq 6
test "$1 $2 $3 $4 $5" = "api --hostname gitlab.com --method GET"
test "$PWD" = "/"
test -z "\${GITLAB_HOST-}"
case "$6" in
  '${endpoint}?state=opened&per_page=20'|'${endpoint}?state=opened&per_page=20&search=A%26state%3Dclosed') echo '[${issue}]' ;;
  '${endpoint}/9'|'${endpoint}/8') echo '${issue}' ;;
  '${endpoint}/90') printf '%s' '${sensitive}' ;;
  *) echo private-data >&2; exit 1 ;;
esac
`, { mode: 0o700 });
    process.env.PATH = dir;
    process.env.GITLAB_HOST = "wrong.example";
    const source = gitlab(project);
    const signal = new AbortController().signal;
    expect(source.id).not.toBe(gitlab("other/site").id);
    for (const query of ["", "A&state=closed"]) {
      expect(await source.search!(query, signal)).toEqual([{ title: "Tunnel", ref }]);
    }
    expect(await source.read(ref, signal)).toBe("Tunnel\n\nKeep it private.");
    await expect(source.read(ref.replace("/9", "/8"), signal)).rejects.toThrow("Unexpected GitLab issue");
    expect(await source.read(ref + "0", signal)).toBe(
      "[credential omitted]\n\nUse a tunnel.\n[credential omitted]\n[credential omitted]\n[credential omitted]\nDone.");
    await expect(source.read(ref + "1", signal)).rejects.toThrow(/^GitLab issue lookup failed\. Check glab access to this project\.$/);
  } finally {
    if (PATH === undefined) delete process.env.PATH;
    else process.env.PATH = PATH;
    if (GITLAB_HOST === undefined) delete process.env.GITLAB_HOST;
    else process.env.GITLAB_HOST = GITLAB_HOST;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("malformed projects, unscoped references and cancelled lookups fail before invoking glab", async () => {
  for (const path of ["site", "../site", "org//site", "org/site?x", "org/site%2Fsub", "org/--help"]) {
    expect(() => gitlab(path)).toThrow("namespace/project");
  }
  const source = gitlab(project);
  for (const invalid of ["9", ref + "/notes", ref + "?x", ref.replace("team", "other")]) {
    await expect(source.read(invalid, new AbortController().signal)).rejects.toThrow("issue URL");
  }
  await expect(source.read(ref, AbortSignal.abort(new Error("stopped")))).rejects.toThrow("stopped");
});

test("GitLab discovery checks the exact GET each time, including after successful reads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gitlab-session-"));
  const { PATH } = process.env;
  const readme = Buffer.from("Project guide\ntoken=secret").toString("base64");
  const search = "projects?membership=true&simple=true&per_page=10&search=site%26foo";
  const file = endpoint.replace("/issues", "/repository/files/README.md?ref=HEAD");
  const index = endpoint + "?state=opened&per_page=20";
  const endpoints = [search, file, index, endpoint + "/9"];
  const workItem = ref.replace("/issues/", "/work_items/");
  const item = { ...JSON.parse(issue), web_url: workItem };
  const responses = [
    [{ path_with_namespace: project, extra: "private metadata" }],
    { file_path: "README.md", encoding: "base64", content: readme },
    [item], item,
  ];
  const signal = new AbortController().signal;
  const requests: string[] = [];
  let permit = true;
  const reader = sessionGitlab(async (argv, stop) => {
    expect(stop).toBe(signal);
    expect(argv.slice(0, -1)).toEqual(["glab", "api", "--hostname", "gitlab.com", "--method", "GET"]);
    requests.push(argv.at(-1)!);
    return permit;
  });
  try {
    const cases = endpoints.map((arg, i) => "  '" + arg + "') echo '" + JSON.stringify(responses[i]) + "' ;;");
    writeFileSync(join(dir, "glab"), ["#!/bin/sh", "set -eu", 'case "$6" in', ...cases, "  *) exit 1 ;;", "esac"].join("\n"), { mode: 0o700 });
    process.env.PATH = dir;
    const hits = await reader.search!("site&foo", signal);
    expect(hits).toHaveLength(2);
    expect(JSON.stringify(hits)).not.toContain("private metadata");
    expect(await reader.read(hits[0].ref, signal)).toBe("Project guide\n[credential omitted]");
    expect(await reader.read(hits[1].ref, signal)).toContain(workItem);
    expect(await reader.read(workItem, signal)).toBe("Tunnel\n\nKeep it private.");
    expect(requests).toEqual(endpoints);
    for (const invalid of [ref + "?x", ref.replace("team", ".."), ref.replace("gitlab.com", "other.example"),
      hits[0].ref.replace("README.md", "private.env")]) {
      await expect(reader.read(invalid, signal)).rejects.toThrow();
    }
    await expect(reader.search!(" ", signal)).rejects.toThrow();
    expect(requests).toEqual(endpoints);
    permit = false;
    await expect(reader.read(ref, signal)).rejects.toThrow("denied");
    await expect(reader.search!("site&foo", signal)).rejects.toThrow("denied");
    expect(requests).toEqual([...endpoints, endpoints[3], search]);
  } finally {
    if (PATH === undefined) delete process.env.PATH;
    else process.env.PATH = PATH;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a denied or cancelled GitLab request cannot start glab", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gitlab-rejected-"));
  const { PATH } = process.env;
  try {
    writeFileSync(join(dir, "glab"), "#!/bin/sh\necho ran > " + JSON.stringify(join(dir, "ran")), { mode: 0o700 });
    process.env.PATH = dir;
    const stopped = new AbortController();
    await expect(gitlab(project, async () => false).read(ref, stopped.signal)).rejects.toThrow("denied");
    const reader = sessionGitlab(async () => { stopped.abort(new Error("cancelled")); return true; });
    await expect(reader.read(ref, stopped.signal)).rejects.toThrow("cancelled");
    expect(await Bun.file(join(dir, "ran")).exists()).toBe(false);
  } finally {
    if (PATH === undefined) delete process.env.PATH;
    else process.env.PATH = PATH;
    rmSync(dir, { recursive: true, force: true });
  }
});
