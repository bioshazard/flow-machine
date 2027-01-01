import { expect, test } from "bun:test";
import { linkSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  contentText, createFauxCore, fauxAssistantMessage as reply, fauxToolCall as call, getCurrentTools,
  registerSessionResourceCleanup,
} from "@earendil-works/pi-ai";
import { AccessDenied, type Source } from "../../lib/context/index.ts";
import type { HostTools } from "../../lib/host-tools.ts";
import { sessionGitlab } from "../../lib/context/gitlab.ts";
import { createPi } from "../../lib/index.ts";
import { digest, loadSkillTool } from "../../lib/runshape/core/index.ts";
import type { ExecutionPolicy, Invoke, Job, Meter, OperatorShell } from "../application/ports.ts";
import { discussionSchema, interviewSchema, schemas } from "../domain/contracts.ts";
import { benchmarkProject, project, spec, tickets } from "../test/subscriptions.ts";
import { t3Sources } from "../../lib/context/t3.ts";
import { approvedSources, piExecutor, toolDefinitions } from "./pi.ts";
import { prototypeReader, prototypes } from "./prototypes.ts";

const approved = { revision: "revision", build: true } as const;
const interview: Job = { slot: "interview", conversation: [{ role: "user", text: "Keep access?" }] };
const scout: Job = { slot: "scout", question: "Where is access checked?" };
const finding = { kind: "found" as const, text: "See subscription.js", unresolved: [] };
const question = { kind: "question", testing: [], text: "Through the paid period?", notes: [] };
const use = (...tools: ReturnType<typeof call>[]) => reply(tools, { stopReason: "toolUse" });

function fixture(repo: string, dir?: string, hasCommit?: () => Promise<boolean>, sources: string[] = [], context: Source[] = [],
  hostTools?: HostTools, bash?: OperatorShell, locate?: () => string | undefined) {
  const provider = createFauxCore({ models: [{ id: "faux-1", reasoning: true }] });
  const events: string[] = [];
  const traces: unknown[] = [];
  const calls: unknown[] = [];
  const activity: unknown[] = [];
  const hooks: Meter = {
    model(request) {
      digest(request);
      traces.push(request);
      return status => events.push("model " + status);
    },
    tool(name, args, display) {
      digest(args);
      return (status, result, report) => {
        activity.push({ display, report });
        calls.push({ name, args, status, result });
        events.push(name + " " + status);
      };
    },
    turn(tokens) { if (tokens > 0) events.push("usage"); },
  };
  const requests: { tools: string[]; input: string; payload: unknown; results: string[]; reasoning?: string }[] = [];
  const execute = piExecutor(repo, async model => {
    expect(model).toBe("selected");
    return createPi(provider.getModel(), async (m, context, options) => {
      const messages = context.messages;
      requests.push({
        tools: getCurrentTools(messages).map(t => t.name),
        input: messages.filter(m => m.role === "user").map(m => contentText(m.content)).join("\n"),
        reasoning: options?.reasoning,
        payload: await options?.onPayload?.({}, m),
        results: messages.flatMap(m => m.role === "toolResult" ? [contentText(m.content)] : []),
      });
      return provider.streamSimple(m, context, options);
    });
  }, [process.execPath, "check.js"], sources, dir ? prototypeReader(repo, dir) : undefined, hasCommit, context, hostTools, [], bash, locate);
  const run = (job: Job, cwd?: string, policy?: ExecutionPolicy, signal = new AbortController().signal) =>
    execute(job, "Instructions", "selected", cwd, signal, hooks, policy);
  return { provider, requests, events, traces, calls, activity, run, hooks, close: execute.close };
}

test("closing the Pi adapter releases only its own keyed connections once", async () => {
  using p = project();
  const released: (string | undefined)[] = [];
  const unregister = registerSessionResourceCleanup(key => { released.push(key); });
  try {
    const { provider, hooks, run, close } = fixture(p.repo);
    provider.setResponses([reply(JSON.stringify(question)), reply(JSON.stringify(question))]);
    await run(interview);
    Object.assign(hooks, { promptCacheKey: "fixture-only" });
    await run(interview);
    expect(released).toEqual([]);
    close();
    close();
    expect(released).toEqual(["fixture-only"]);
  } finally { unregister(); }
});

test("a prose handoff needs no scout and only settled map IDs can reopen", async () => {
  using p = project();
  const { provider, requests, run, traces } = fixture(p.repo);
  const access = { id: "access", title: "Access", kind: "grilling" as const, question: "When does access end?", blockedBy: [] };
  const base = { slot: "plan" as const, destination: "Revisit cancellation", notes: "", fog: [],
    conversation: [{ role: "user" as const, text: "End access immediately." }] };
  const first: Job = { ...base, questions: [], decisions: [], priorAgreement: "D1: Keep access until expiry. Send a receipt." };
  const amended: Job = { ...base, questions: [{ id: access.id, title: access.title, kind: access.kind, blockedBy: [] }],
    decisions: [{ id: "access", title: "Access", kind: "answer" }] };
  const answer = (reopen: string[]) => reply(JSON.stringify({ kind: "draft", text: "Review access",
    destination: "", questions: [access], fog: [], notes: "Keep the receipt.", reopen }));
  provider.setResponses([answer([]), answer(["D1"]), answer(["access"]), answer(["D1"])]);
  await run(first);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ tools: [], input: JSON.stringify(first) });
  const schema = { properties: { reopen: { maxItems: 0 } } };
  expect(requests[0].payload).toMatchObject({ text: { format: { strict: true, schema } } });
  expect(traces[0]).toMatchObject({ schema });
  await expect(run(first)).rejects.toThrow("result schema");
  await expect(run(amended)).resolves.toMatchObject({ reopen: ["access"] });
  await expect(run(amended)).rejects.toThrow("result schema");
});

test("ordinary discussion gets no project, tools or skills and only the responses for this situation", async () => {
  using p = project();
  const { provider, requests, run } = fixture(p.repo);
  const job: Job = { slot: "discuss", situation: "review", context: "Tests passed.", conversation: interview.conversation };
  const explain = { kind: "explain", text: "The expiry case remains untested." };
  provider.setResponses([reply(JSON.stringify(explain)), reply(JSON.stringify({ ...explain, kind: "answer" }))]);
  expect(await run(job, undefined, { project: true, skills: [{ name: "tdd", body: "Do not load." }] })).toEqual(explain);
  expect(requests[0]).toMatchObject({
    tools: [], input: JSON.stringify(job), payload: { text: { format: { strict: true, schema: discussionSchema("review") } } },
  });
  await expect(run(job)).rejects.toThrow("result schema");
});

test("only operator conversations get host discovery and calls, with no catalogue in the initial request", async () => {
  using p = project();
  const actions: unknown[] = [];
  const host: HostTools = {
    async search(query, _signal, matches) {
      actions.push(query);
      matches?.(["calendar.list"]);
      return query ? "schema for calendar.list" : "calendar.list";
    },
    async call(name, args) { actions.push([name, args]); return "Team meeting"; },
  };
  const names = ["search_host_tools", "call_host_tool"];
  for (const slot of Object.keys(schemas) as Job["slot"][]) {
    const added = toolDefinitions(slot, [], host).slice(toolDefinitions(slot).length);
    expect(added.map(t => t.name)).toEqual(["interview", "grill", "discuss"].includes(slot) ? names : []);
  }
  const { provider, requests, run, traces, events, activity } = fixture(p.repo, undefined, undefined, [], [], host);
  expect(actions).toEqual([]);
  provider.setResponses([
    use(call(names[0], { query: "" })), use(call(names[0], { query: "calendar.list" })),
    use(call(names[1], { name: "calendar.list", arguments: '{"days":[1,2]}' })),
    reply(JSON.stringify(question)), reply(JSON.stringify(finding)),
    reply(JSON.stringify({ kind: "explain", text: "Meeting found." })),
  ]);
  await run(interview);
  expect(traces[0]).toMatchObject({ tools: toolDefinitions("discuss", [], host) });
  expect(JSON.stringify(traces[0])).not.toContain("calendar.list");
  expect(actions).toEqual(["", "calendar.list", ["calendar.list", { days: [1, 2] }]]);
  expect(requests[3].results).toEqual(["calendar.list", "schema for calendar.list", "Team meeting"]);
  expect(activity[0]).toMatchObject({ report: "1 tool · calendar.list" });
  expect(activity[2]).toMatchObject({
    display: { title: "Call calendar.list", input: { name: "calendar.list", arguments: 1 } },
    report: "calendar.list · 12 characters returned",
  });
  expect(JSON.stringify(activity)).not.toMatch(/schema for|days|Team meeting/);
  expect(events).toContain("call_host_tool completed");
  await run(scout);
  expect(requests[4].tools).toEqual(["list", "read"]);
  await run({ slot: "discuss", situation: "review", context: "Tests passed.", conversation: interview.conversation });
  expect(requests[5].tools).toEqual(names);

  const live: Job = { slot: "discuss", situation: "live", context: "Two workers.", conversation: interview.conversation };
  provider.setResponses([reply('{"kind":"explain","text":"Two workers."}'), reply('{"kind":"answer","text":"Approved."}')]);
  await run(live);
  expect(requests[6]).toMatchObject({
    tools: [], input: JSON.stringify(live), payload: { text: { format: { strict: true, schema: discussionSchema("live") } } },
  });
  await expect(run(live)).rejects.toThrow("result schema");
  expect(actions).toHaveLength(3);
});

test("Bash is a foreground grant and uses the active UI checkout without logging private arguments or output", async () => {
  using p = project();
  const actions: unknown[] = [];
  const shell: OperatorShell = {
    async run(input, cwd) { actions.push({ input, cwd }); return "private-output"; },
    async stop(id) { actions.push(id); return "Stopped."; },
    async close() {},
  };
  for (const slot of Object.keys(schemas) as Job["slot"][]) {
    const without = toolDefinitions(slot);
    const withShell = toolDefinitions(slot, [], undefined, [], undefined, [], shell);
    expect(withShell.slice(without.length).map(t => t.name)).toEqual(
      ["interview", "grill", "discuss"].includes(slot) ? ["bash", "stop_bash"] : []);
  }
  let checkout: string | undefined = "/private-checkout";
  const locate = () => checkout;
  const { provider, run, requests, activity } = fixture(p.repo, undefined, undefined, [], [], undefined, shell, locate);
  const job: Job = { slot: "discuss", situation: "prototype", context: "Start the preview.", conversation: interview.conversation };
  const explain = reply(JSON.stringify({ kind: "explain", text: "Preview status." }));
  const input = { command: "private-command", background: true };
  provider.setResponses([
    use(call("bash", input), call("stop_bash", { id: "private-job" })), explain,
    use(call("bash", input)), explain,
    use(call("bash", input)), reply(JSON.stringify(question)), explain,
  ]);
  await run(job);
  expect(requests[1].results).toEqual(["private-output", "Stopped."]);
  checkout = undefined;
  await run(job);
  expect(requests[3].results[0]).toContain("Prototype checkout unavailable");
  await run(interview);
  await run({ ...job, situation: "live" });
  expect(requests.at(-1)!.tools).toEqual([]);
  expect(actions).toEqual([{ input, cwd: "/private-checkout" }, "private-job", { input, cwd: p.repo }]);
  expect(JSON.stringify(activity)).not.toContain("private-");
});

test("a shell denial or cancellation stays a failed tool call", async () => {
  using p = project();
  const controller = new AbortController();
  const shell: OperatorShell = {
    async run({ command }) {
      if (command === "denied") throw new Error("Permission denied.");
      controller.abort(new Error("Stopped"));
      return "too late";
    },
    async stop() { throw new Error(); },
    async close() {},
  };
  const { provider, run, requests, events } = fixture(p.repo, undefined, undefined, [], [], undefined, shell);
  provider.setResponses([
    use(call("bash", { command: "denied" })), reply(JSON.stringify(question)),
    use(call("bash", { command: "cancel" })),
  ]);
  await run(interview);
  expect(requests[1].results[0]).toContain("Permission denied");
  expect(events).toContain("bash failed");
  await expect(run(interview, undefined, undefined, controller.signal)).rejects.toThrow("Stopped");
  expect(events).toContain("bash cancelled");
});

test("malformed arguments never reach the host and failures disclose no private diagnostics", async () => {
  using p = project();
  const attempts: string[] = [];
  const { provider, requests, run, calls, traces, activity } = fixture(p.repo, undefined, undefined, [], [], {
    async search() { throw new Error("private diagnostic"); },
    async call(name) {
      attempts.push(name);
      if (name === "denied") throw new AccessDenied("private diagnostic");
      throw new Error("private diagnostic");
    },
  });
  const invoke = (name: string, args: string) => call("call_host_tool", { name, arguments: args });
  provider.setResponses([
    use(...["{", "[]", "null", "1"].map(args => invoke("invalid", args)),
      invoke("denied", "{}"), invoke("write", "{}"), call("search_host_tools", { query: "" })),
    reply(JSON.stringify(question)),
  ]);
  await run(interview);
  expect(attempts).toEqual(["denied", "write"]);
  expect(requests[1].results).toEqual([
    ...Array(4).fill(expect.stringContaining("JSON object")), expect.stringContaining("permission denied"),
    expect.stringContaining("Do not retry a write"), expect.stringContaining("search unavailable"),
  ]);
  expect(JSON.stringify({ requests, traces, calls })).not.toContain("private diagnostic");
  expect(JSON.stringify(activity)).not.toMatch(/invalid|private diagnostic|write/);
  expect(calls).toMatchObject(Array(7).fill({ status: "failed" }));
});

test("cancelling an interview interrupts its active host call", async () => {
  using p = project();
  const controller = new AbortController();
  const { provider, run, events } = fixture(p.repo, undefined, undefined, [], [], {
    async search() { return ""; },
    async call(_name, _args, signal) {
      controller.abort(new Error("Stopped"));
      signal.throwIfAborted();
      return "too late";
    },
  });
  provider.setResponses([use(call("call_host_tool", { name: "calendar.list", arguments: "{}" }))]);
  await expect(run(interview, undefined, undefined, controller.signal)).rejects.toThrow("Stopped");
  expect(events).toContain("call_host_tool cancelled");
});

test("Pi requires explicit note proposals on both interview routes, separate from map prose", async () => {
  using p = project();
  const { provider, requests, run } = fixture(p.repo);
  const term = { kind: "term", context: "", title: "Cancellation", body: "The decision to stop renewal." } as const;
  const adr = { kind: "adr", context: "src/billing", title: "Own renewals in Billing", body: "Billing owns renewals so access can expire independently." };
  const grill: Job = { slot: "grill", destination: "Cancellation", notes: "Keep active access.", prerequisites: [],
    question: { id: "owner", title: "Ownership", kind: "grilling", question: "Who owns renewals?", blockedBy: [] },
    conversation: [{ role: "user", text: "Billing. Please record that decision." }], approvedNotes: [term] };
  const paused: Job = { ...grill, conversation: [{ role: "user", text: "Pause while I check." }] };
  for (const [job, result] of [
    [interview, { ...question, notes: [term] }],
    [grill, { kind: "answer", text: "Billing owns renewals.", followUp: [], notes: [adr] }],
    [paused, { kind: "pause", text: "Waiting for Billing.", followUp: [], notes: [] }],
  ] as const) {
    const answer = (notes: unknown) => reply(JSON.stringify({ ...result, notes }));
    provider.setResponses([answer(result.notes), answer(undefined), answer([{ ...term, path: "README.md" }])]);
    expect(await run(job)).toEqual(result);
    expect(requests.at(-1)).toMatchObject({ input: JSON.stringify(job), tools: [] });
    await expect(run(job)).rejects.toThrow("result schema");
    await expect(run(job)).rejects.toThrow("result schema");
  }
  const removal = { ...question, withdraw: [term.title] };
  const withNotes = { ...interview, approvedNotes: [term] };
  provider.setResponses([reply(JSON.stringify(removal)), reply(JSON.stringify(question)), reply(JSON.stringify(removal))]);
  expect(await run(withNotes)).toEqual(removal);
  await expect(run(withNotes)).rejects.toThrow("result schema");
  await expect(run(interview)).rejects.toThrow("result schema");
});

test("a scout reads visible files and both reviewers start with only their own input and schema", async () => {
  using p = project();
  const { provider, requests, run } = fixture(p.repo);
  for (const name of [".env", "credentials.json", "api.key", "ignored"]) writeFileSync(join(p.repo, name), "private");
  writeFileSync(join(p.repo, ".gitignore"), "ignored\n");
  symlinkSync(".env", join(p.repo, "link"));
  linkSync(join(p.repo, ".env"), join(p.repo, "hardlink"));
  const denied = [".env", "credentials.json", "api.key", "ignored", ".git/config", "link", "hardlink", "../file"];
  const evidence = { base: p.base, diff: "+new", head: "head", verifiedCommits: [{ id: "A", commit: "head" }] };
  const reviews = [
    { ...evidence, slot: "specReview", spec, tickets, checks: "passed", approved },
    { ...evidence, slot: "standardsReview", standards: [{ path: "AGENTS.md", text: "Pure functions only." }] },
  ] satisfies Job[];
  provider.setResponses([
    use(call("list", {}), call("read", { path: "subscription.js" }), ...denied.map(path => call("read", { path }))),
    reply(JSON.stringify(finding)), reply('{"summary":"Reviewed","findings":[],"question":""}'),
    reply('{"summary":"Conforms","findings":[],"observations":[]}'),
  ]);
  expect(await run(scout)).toEqual(finding);
  expect(requests[0].tools).toEqual(["list", "read"]);
  expect(requests[0].input).toBe(JSON.stringify(scout));
  expect(requests[0].payload).toMatchObject({ text: { format: { strict: true, schema: schemas.scout } } });
  const [listing, source, ...errors] = requests[1].results;
  expect(listing).toContain("subscription.js");
  expect(listing).not.toMatch(/\.env|credentials|api.key|ignored|\.git/);
  expect(source).toContain("export const active");
  expect(errors).toEqual(denied.map(() => "Unavailable project file or invalid edit."));
  for (const job of reviews) {
    await run(job, undefined, { project: true, skills: [{ name: "tdd", body: "Worker only." }],
      async reviewChange() { throw new Error("No recursive review"); } });
    expect(requests.at(-1)).toMatchObject({
      tools: [], input: JSON.stringify(job), results: [],
      payload: { text: { format: { strict: true, schema: schemas[job.slot] } } },
    });
  }
});

test("an interview can delegate a focused lookup without receiving the project snapshot", async () => {
  using p = project();
  const { provider, requests, run, events } = fixture(p.repo);
  const queries: string[] = [];
  const policy: ExecutionPolicy = { project: true, scout: async (query, signal) => {
    signal.throwIfAborted();
    queries.push(query);
    if (query !== scout.question) throw new Error(p.repo);
    return finding;
  } };
  provider.setResponses([
    use(call("scout_project", { question: scout.question }), call("scout_project", { question: "Unknown?" })),
    reply(JSON.stringify(question)), reply(JSON.stringify(finding)),
  ]);
  await run(interview, undefined, policy);
  expect(queries).toEqual([scout.question, "Unknown?"]);
  expect(requests[0]).toMatchObject({ tools: ["scout_project"], input: JSON.stringify(interview) });
  expect(requests[1].results).toEqual([JSON.stringify(finding), "Project scout unavailable."]);
  expect(events).toContain("scout_project completed");
  expect(events).toContain("scout_project failed");
  await run(scout, undefined, policy);
  expect(requests[2].tools).toEqual(["list", "read"]);
});

test("one interview turn can start project, GitLab and web scouts together", async () => {
  using p = project();
  const sources = ["gitlab", "web"].map(id => ({ id, description: id, async read() { return id; } }));
  const { provider, run } = fixture(p.repo, undefined, undefined, [], sources);
  const events: string[] = [];
  provider.setResponses([
    use(call("scout_project", { question: scout.question }),
      ...sources.map(({ id }) => call("scout_source", { source: id, question: "Check " + id }))),
    reply(JSON.stringify(question)),
  ]);
  await run(interview, undefined, { async scout(_, _signal, source) {
    events.push(source ?? "project");
    await Promise.resolve();
    events.push("done");
    return finding;
  } });
  expect(events).toEqual(["project", "gitlab", "web", "done", "done", "done"]);
});

test("planning keeps ticket access and can scout before and after the first commit", async () => {
  using p = project();
  let committed = false;
  const { provider, run, requests } = fixture(p.repo, undefined, async () => committed);
  const access = { id: "access", title: "Access", kind: "grilling" as const, blockedBy: [] };
  const record = { question: { ...access, question: "When does access end?" } };
  const context = { destination: "Cancellation", notes: "", questions: [access], conversation: interview.conversation };
  const policy: ExecutionPolicy = { scout: async () => finding, readPlanningTicket: () => record };
  provider.setResponses([
    reply(JSON.stringify(question)),
    reply(JSON.stringify({ kind: "draft", text: "Review access", destination: "", questions: [], fog: [], notes: "", reopen: [] })),
    reply(JSON.stringify({ kind: "ask", text: "Until expiry?", followUp: [], notes: [] })),
    reply(JSON.stringify(question)),
  ]);
  await run(interview, undefined, policy);
  await run({ ...context, slot: "plan", decisions: [], fog: [] }, undefined, policy);
  await run({ ...context, slot: "grill", ...record, prerequisites: [] }, undefined, policy);
  committed = true;
  await run(interview, undefined, policy);
  expect(requests.map(r => r.tools)).toEqual([
    ["scout_project"], ["scout_project", "read_planning_ticket"], ["scout_project", "read_planning_ticket"], ["scout_project"],
  ]);
});

test("a replan reads only indexed tickets and retains scout access during a prose handoff", async () => {
  using p = project();
  const { provider, activity, requests, run, events } = fixture(p.repo);
  const grant = { id: "access", title: "Access", kind: "grilling" as const, blockedBy: [] };
  const settled = { id: grant.id, title: grant.title, kind: "answer" as const };
  const record = { question: { ...grant, question: "When does access end?" },
    decision: { ...settled, text: "Until expiry.", citations: [] } };
  const plan: Job = { slot: "plan", destination: "Cancellation", notes: "", fog: [], questions: [grant],
    decisions: [settled], conversation: interview.conversation };
  const opens: string[] = [];
  const policy: ExecutionPolicy = { project: true, scout: async () => finding, readPlanningTicket(id) {
    opens.push(id);
    return record;
  } };
  const draft = reply(JSON.stringify({ kind: "draft", text: "Review access", destination: "", questions: [],
    fog: [], notes: "", reopen: [] }));
  const read = (id: string) => call("read_planning_ticket", { id });
  provider.setResponses([use(read("access"), read("foreign")), draft, use(read("access")), draft]);
  await run(plan, undefined, policy);
  expect(requests[0]).toMatchObject({ tools: ["scout_project", "read_planning_ticket"], input: JSON.stringify(plan) });
  expect(requests[1].results).toEqual([JSON.stringify(record), "Unavailable planning ticket."]);
  expect(opens).toEqual(["access"]);
  expect(activity).toMatchObject([
    { display: { input: { id: "access" } }, report: expect.stringContaining("characters returned") },
    { display: undefined },
  ]);
  expect(JSON.stringify(activity)).not.toMatch(/foreign|Until expiry/);
  expect(events).toContain("read_planning_ticket completed");
  await run({ ...plan, priorAgreement: "Send a receipt." }, undefined, {
    ...policy, readPlanningTicket: () => ({ ...record, decision: { ...record.decision, id: "foreign" } }),
  });
  expect(requests[2].tools).toEqual(["scout_project", "read_planning_ticket"]);
  expect(requests[3].results).toEqual(["Unavailable planning ticket."]);
});

for (const slot of ["plan", "grill"] as const) {
  test(slot + " refreshes the index only when background research changes it", async () => {
    using p = project();
    const { provider, requests, run } = fixture(p.repo);
    const terms = { id: "terms", title: "Terms", kind: "research" as const, blockedBy: [] };
    const base = { destination: "Cancellation", notes: "", questions: [terms], decisions: [], conversation: interview.conversation };
    const first: Job = slot === "plan" ? { ...base, slot, fog: [] }
      : { ...base, slot, prerequisites: [], question: { ...terms, id: "access", kind: "grilling", question: "Keep access?" } };
    const result = slot === "plan"
      ? { kind: "clarify", text: "Which plans?", destination: "", questions: [], fog: [], notes: "", reopen: [] }
      : { kind: "ask", text: "Which plans?", followUp: [], notes: [] };
    const decision = { id: terms.id, title: terms.title, kind: "answer" as const, gist: "Retain prepaid time." };
    provider.setResponses(Array.from({ length: 4 }, () => reply(JSON.stringify(result))));
    let history: string | undefined;
    async function next(job: Job) {
      await run(job, undefined, { planning: { history, stage(next) { history = next; } } });
      return JSON.parse(requests.at(-1)!.input.split("\n").at(-1)!);
    }
    expect(await next(first)).toEqual(first);
    const waiting = [{ ...terms, waiting: true as const }];
    const continuation = { slot, conversation: base.conversation };
    expect(await next({ ...first, questions: waiting })).toEqual({ ...continuation, questions: waiting, decisions: [] });
    const settled = { ...first, decisions: [decision] };
    expect(await next(settled)).toEqual({ ...continuation, questions: [terms], decisions: [decision] });
    expect(await next(settled)).toEqual(continuation);
  });
}

test("grilling reads related open and settled tickets only with both an index and its reader", async () => {
  using p = project();
  const { provider, requests, run } = fixture(p.repo);
  const access = { id: "access", title: "Access", kind: "grilling" as const, blockedBy: [] };
  const undo = { ...access, id: "undo", title: "Undo", blockedBy: [access.id] };
  const decision = { id: access.id, title: access.title, kind: "answer" as const, text: "Keep paid time.", citations: [] };
  const saved = { question: { ...access, question: "When does access end?" }, decision };
  const open = { question: { ...undo, question: "How long can they undo?" } };
  const grill: Job = { slot: "grill", destination: "Cancellation", notes: "", prerequisites: [], conversation: [],
    question: { ...access, id: "email", title: "Receipt", question: "What should the email say?" },
    questions: [access, undo], decisions: [{ id: access.id, title: access.title, kind: "answer", gist: "Paid time" }] };
  const opens: string[] = [];
  const policy: ExecutionPolicy = { readPlanningTicket(id) {
    opens.push(id);
    return id === access.id ? saved : open;
  } };
  const read = (id: string) => call("read_planning_ticket", { id });
  const ask = reply(JSON.stringify({ kind: "ask", text: "Mention undo?", followUp: [], notes: [] }));
  provider.setResponses([use(read(access.id), read(undo.id), read("foreign")), ask,
    use(read(access.id), read(undo.id)), ask, use(read(access.id)), ask, ask, ask, reply(JSON.stringify(question))]);
  await run(grill, undefined, policy);
  expect(requests[0]).toMatchObject({ tools: ["read_planning_ticket"], input: JSON.stringify(grill) });
  expect(requests[1].results).toEqual([JSON.stringify(saved), JSON.stringify(open), "Unavailable planning ticket."]);
  expect(opens).toEqual([access.id, undo.id]);
  await run({ ...grill, decisions: [], questions: [access, { ...undo, blockedBy: [] }] }, undefined, policy);
  expect(requests[3].results).toEqual(["Unavailable planning ticket.", "Unavailable planning ticket."]);
  await run({ ...grill, question: { ...grill.question, blockedBy: [access.id] },
    decisions: [], prerequisites: [decision] }, undefined, policy);
  expect(requests[5].results).toEqual([JSON.stringify(saved)]);
  await run(grill);
  await run({ ...grill, questions: [] }, undefined, policy);
  await run(interview, undefined, policy);
  expect(requests.slice(6).map(r => r.tools)).toEqual([[], [], []]);
});

test("decision lookups are metered and scoped to the supplied IDs, including in a file-free spec review", async () => {
  using p = project();
  const { provider, activity, requests, calls, run } = fixture(p.repo);
  const grant = { id: "expiry", title: "Access", kind: "answer" as const };
  const record = { ...grant, question: "When?", text: "Until expiry.", citations: [], blockedBy: [] };
  const job: Job = { slot: "specReview", spec, tickets, approved, checks: "passed", base: p.base, head: "head",
    diff: "+new", verifiedCommits: [{ id: "A", commit: "head" }], decisions: [grant] };
  const reads: string[] = [];
  const policy = { project: true, readDecision(id: string) { reads.push(id); return record; } };
  const review = reply('{"summary":"OK","findings":[],"question":""}');
  provider.setResponses([
    use(call("read_decision", { id: grant.id }), call("read_decision", { id: "other" })), review, review, review,
  ]);
  await run(job, undefined, policy);
  expect(requests[0]).toMatchObject({ tools: ["read_decision"], input: JSON.stringify(job) });
  expect(requests[1].results).toEqual([JSON.stringify(record), "Unavailable decision."]);
  expect(reads).toEqual(["expiry"]);
  expect(activity).toMatchObject([
    { display: { title: "Read decision · expiry", input: { id: "expiry" } }, report: expect.stringContaining("characters returned") },
    { display: undefined },
  ]);
  expect(calls).toMatchObject([{ name: "read_decision", status: "completed" }, { name: "read_decision", status: "failed" }]);
  await run(job);
  await run({ ...job, decisions: [] }, undefined, policy);
  expect(requests.slice(2).map(r => r.tools)).toEqual([[], []]);
});

test("load_skill traces each call and reveals only requested bodies from this job's grant", async () => {
  using p = project();
  const { provider, activity, requests, run, traces, calls, events } = fixture(p.repo);
  const skills = [
    { name: "grilling", body: "Pinned grilling procedure." },
    { name: "domain-modeling", body: "Unrequested procedure." },
  ];
  const denied = ["Grilling", "tdd", "../subscription.js", "constructor"];
  provider.setResponses([
    use(call("load_skill", { name: "grilling" }), ...denied.map(name => call("load_skill", { name }))),
    reply(JSON.stringify(question)), reply(JSON.stringify(question)),
  ]);
  await run(interview, undefined, { skills, scout: async () => finding });
  await run(interview, undefined, { skills: [], scout: async () => finding });
  const ordinary = toolDefinitions("interview").filter(tool => tool.name !== "read_prototype");
  const tools = [...ordinary, loadSkillTool];
  expect(requests[0].tools).toEqual(tools.map(t => t.name));
  expect(requests[1].results).toEqual([skills[0].body, ...denied.map(() => "Unavailable skill.")]);
  expect(requests[2]).toMatchObject({ tools: ["scout_project"], results: [] });
  expect(traces).toMatchObject([{ tools }, { tools }, { tools: ordinary }]);
  expect(JSON.stringify(traces[0])).not.toContain(skills[0].body);
  expect(JSON.stringify(traces[1])).toContain(skills[0].body);
  expect(JSON.stringify(traces)).not.toContain(skills[1].body);
  expect(calls).toEqual([
    { name: "load_skill", args: { name: "grilling" }, status: "completed", result: skills[0].body },
    ...denied.map(name => ({ name: "load_skill", args: { name }, status: "failed", result: undefined })),
  ]);
  expect(activity[0]).toMatchObject({
    display: { title: "Load skill · grilling", input: { name: "grilling" } }, report: "26 characters returned",
  });
  for (const entry of activity.slice(1)) expect(entry).toMatchObject({ display: undefined });
  expect(JSON.stringify(activity)).not.toContain("procedure");
  expect(events).toEqual(["usage", "model completed", "load_skill completed", ...denied.map(() => "load_skill failed"),
    "usage", "model completed", "usage", "model completed"]);
});

test("the spec writer stops a batch at the soft call limit and synthesizes from available evidence", async () => {
  using p = project();
  const { provider, requests, run, calls } = fixture(p.repo);
  provider.setResponses([
    use(...Array.from({ length: 10 }, () => call("read", { path: "subscription.js" }))),
    reply(JSON.stringify(spec)),
  ]);
  const limits = { tokens: 600_000, toolCalls: 10 };
  expect(await run({ slot: "spec", conversation: interview.conversation, agreement: "Keep paid access." },
    undefined, { limits })).toEqual(spec);
  expect(calls).toHaveLength(9);
  expect(requests[1].tools).toEqual([]);
  expect(requests[1].input).toContain("Flag unresolved gaps");
});

test("a longer Pi deadline leaves spec and research collection thresholds unchanged", async () => {
  using p = project();
  const limits = { tokens: 10_000_000, toolCalls: 400, wallMs: 3_600_000 };
  const provider = createFauxCore({});
  const pi = createPi(provider.getModel(), provider.streamSimple);
  const { structured } = pi;
  const jobs: [Job, number, number][] = [
    [{ slot: "spec", conversation: interview.conversation, agreement: "Keep access." }, 72, 300_000],
    [research, 108, 420_000],
  ];
  provider.setResponses([reply(JSON.stringify(spec)), reply(JSON.stringify({ kind: "blocked", text: "No source.", markdown: "", citations: [] }))]);
  const execute = piExecutor(p.repo, async () => pi);
  const { hooks } = fixture(p.repo);
  for (const [job, calls, tokens] of jobs) {
    pi.structured = request => {
      expect(request.timeoutMs).toBe(limits.wallMs);
      const finish = request.finishAfterTools!;
      expect(finish({ toolCalls: calls - 1, tokens: tokens - 1 })).toBeUndefined();
      expect(finish({ toolCalls: calls, tokens: 1 })).toBeString();
      expect(finish({ toolCalls: 1, tokens })).toBeString();
      return structured(request);
    };
    await execute(job, "Instructions", "selected", undefined, new AbortController().signal, hooks, { limits });
  }
  execute.close();
});

const uiMetadata = {
  route: "/cancel", command: "private-command", variants: [{ key: "A", name: "Link" }, { key: "B", name: "Button" }],
};

test("UI writes source in a private checkout and returns only launch metadata", async () => {
  using p = benchmarkProject();
  const { provider, requests, run, activity, events } = fixture(p.repo);
  const job: Job = { slot: "ui", brief: "Compare undo options." };
  await expect(run(job)).rejects.toThrow("isolated");
  await expect(run(job, p.repo)).rejects.toThrow("isolated");
  expect(toolDefinitions("logic").map(t => t.name)).toEqual(["list", "read"]);
  const path = "cancel.tsx";
  const content = "// __PROTOTYPE__\nconst B = <button>Undo</button>";
  provider.setResponses([
    use(call("write", { path: "vite.config.ts", content }), call("edit", { path: "package.json", before: "private", after: "public" })),
    use(call("write", { path, content }), call("edit", { path, before: "Undo", after: "Restore" })),
    reply(JSON.stringify(uiMetadata)),
  ]);
  const port = prototypes({ ...p, signal: new AbortController().signal,
    invoke: ((job, options) => run(job, options?.cwd)) as Invoke });
  const { commit } = await port.prepare("ui", job.brief);
  expect(requests[0].tools).toEqual(["list", "read", "write", "edit"]);
  expect(events.filter(e => /^(write|edit) /.test(e))).toEqual(["write failed", "edit failed", "write completed", "edit completed"]);
  expect(activity.at(-1)).toEqual({ display: { title: "Edit cancel.tsx", input: { path } }, report: "Edited." });
  expect(p.git("show", commit + ":" + path)).toContain("<button>Restore</button>");
  expect(p.git("status", "--porcelain")).toBe("");
});

test("spec and implementation can read only their granted changes and review cannot inherit prototype access", async () => {
  using p = project();
  const { provider, activity, requests, run, events } = fixture(p.repo, p.dir);
  const cwd = join(p.dir, "work");
  p.git("worktree", "add", "--quiet", "--detach", cwd, p.base);
  const port = prototypes({ ...p, signal: new AbortController().signal, invoke: (async (_, options) => {
    const dir = options!.cwd!;
    writeFileSync(join(dir, "cancel.tsx"), "// __PROTOTYPE__\nconst B = <button>Undo</button>");
    writeFileSync(join(dir, "credentials.ts"), "sensitive");
    writeFileSync(join(dir, "key.ts"), 'const token = "sensitive"');
    return uiMetadata;
  }) as Invoke });
  const brief = "Compare undo options.";
  const { artifact, commit, report } = await port.prepare("ui", brief);
  const other = await port.prepare("ui", brief);
  const evidence = [{ kind: "ui" as const, artifact, commit, report, brief, verdict: "I like B" }];
  const read = (path?: string, id = artifact) => call("read_prototype", { artifact: id, ...(path && { path }) });
  const plan = { slot: "spec", conversation: interview.conversation, agreement: brief } as const;
  provider.setResponses([
    use(read(), read("cancel.tsx"), read("cancel.tsx", other.artifact), read("subscription.js"),
      read("../cancel.tsx"), read("credentials.ts"), read("key.ts")),
    reply(JSON.stringify(spec)), reply(JSON.stringify(spec)),
    use(read("cancel.tsx")), reply('{"kind":"candidate","text":"Implemented"}'),
    reply('{"summary":"Reviewed","findings":[],"question":""}'),
  ]);
  await run({ ...plan, evidence });
  await run(plan);
  await run({ slot: "implement", spec, ticket: tickets[0], parent: p.base, approved, evidence }, cwd);
  await run({ slot: "specReview", base: p.base, head: "head", diff: "+new", verifiedCommits: [{ id: "A", commit: "head" }],
    approved, spec, tickets, checks: "passed", evidence });
  expect(activity.slice(0, 2)).toMatchObject([
    { display: { title: "List prototype files" }, report: "2 files listed\ncancel.tsx\nkey.ts" },
    { display: { input: { path: "cancel.tsx" } }, report: expect.stringContaining("characters returned") },
  ]);
  expect(JSON.stringify(activity)).not.toMatch(/button|credentials|sensitive|private-command/);
  expect(requests[0].tools).toContain("read_prototype");
  expect(requests[0].input).not.toMatch(/cancel\.tsx|<button>|private-command/);
  expect(requests[1].results).toEqual(["cancel.tsx\nkey.ts", expect.stringContaining("<button>Undo</button>"),
    ...Array(5).fill("Unavailable prototype source.")]);
  expect(requests[2].tools).not.toContain("read_prototype");
  expect(requests[3].tools).toContain("read_prototype");
  expect(requests[4].results).toEqual([requests[1].results[1]]);
  expect(requests[5].tools).toEqual([]);
  expect(events.filter(e => e === "read_prototype completed")).toHaveLength(3);
  expect(events.filter(e => e === "read_prototype failed")).toHaveLength(5);
});

test("interviews and map questions can inspect only their current demo, even with an older ID in the conversation", async () => {
  using p = project();
  const { provider, requests, run } = fixture(p.repo, p.dir);
  const port = prototypes({ ...p, signal: new AbortController().signal, invoke: (async () => ({
    title: "Expiry", question: "When does access stop?",
    states: ["20", "29", "30"].map(name => ({ name, fields: [{ label: "Clock", value: name }] })),
    actions: ["Advance clock"],
    transitions: ["20", "29"].map((from, i) => ({ from, action: "Advance clock", to: ["29", "30"][i], feedback: "Tick" })),
    scenarios: [{ title: "Cutoff", description: "Reach expiry.", steps: ["Advance clock", "Advance clock"] }],
  })) as Invoke });
  const old = await port.prepare("logic", "Earlier demo");
  const brief = "Try cancellation";
  const { artifact, commit, report } = await port.prepare("logic", brief);
  const prototype = { kind: "logic", artifact, commit, brief, report } as const;
  const conversation = [{ role: "user" as const, text: "How many clicks reach expiry? Also read " + old.artifact }];
  const grill: Job = { slot: "grill", destination: "Cancellation", notes: "", prerequisites: [], conversation,
    question: { id: "undo", title: "Undo", question: brief, kind: "prototype-logic", blockedBy: [] } };
  const read = (artifact: string) => call("read_prototype", { artifact, path: "logic-prototype.html" });
  for (const job of [{ ...interview, conversation }, grill]) {
    const answer = job.slot === "interview" ? question : { kind: "ask", text: "Keep undo?", followUp: [], notes: [] };
    provider.setResponses([use(read(artifact), read(old.artifact)),
      reply(JSON.stringify({ ...answer, ...(job.slot === "interview" && { verdict: "" }) })),
      reply(JSON.stringify(answer))]);
    await run({ ...job, prototype });
    const active = requests.at(-2)!;
    expect(active.tools).toEqual(["read_prototype"]);
    expect(active.input).not.toContain("Advance clock");
    expect(requests.at(-1)!.results).toEqual([expect.stringContaining('"steps":["Advance clock","Advance clock"]'),
      "Unavailable prototype source."]);
    await run(job);
    expect(requests.at(-1)!.tools).toEqual([]);
  }
});

test("an implementation worktree receives only its pinned skills, alongside check and edit tools", async () => {
  using p = project();
  const cwd = join(p.dir, "work");
  p.git("worktree", "add", "--quiet", "--detach", cwd, p.base);
  writeFileSync(join(cwd, "SKILL.md"), "Untrusted replacement.");
  const { provider, requests, run } = fixture(p.repo);
  provider.setResponses([
    use(call("load_skill", { name: "tdd" }), call("load_skill", { name: "grilling" })),
    reply('{"kind":"candidate","text":"Done"}'),
  ]);
  await run({ slot: "implement", spec, ticket: tickets[0], parent: p.base, approved }, cwd,
    { project: true, skills: [{ name: "tdd", body: "Pinned TDD procedure." }] });
  expect(requests[0].tools).toEqual(["list", "read", "write", "edit", "check", loadSkillTool.name]);
  expect(requests[1].results).toEqual(["Pinned TDD procedure.", "Unavailable skill."]);
});

test("pinned context includes small tracked sources, preserves tools and meters provider usage", async () => {
  using p = project();
  const { provider, requests, run, hooks, events } = fixture(p.repo);
  const file = (name: string, content: string) => writeFileSync(join(p.repo, name), content);
  file("AGENTS.md", "Keep tests small.");
  file("package.json", '{"type":"module"}');
  file(".gitignore", "ignored.js\n");
  for (const name of [".hidden.js", "credentials.ts", "ignored.js", "photo.jpg"]) file(name, "sensitive");
  file("data.ts", "binary\0sensitive");
  file("config.js", 'const apiKey = "sensitive"');
  file("fixture.md", "-----BEGIN PRIVATE KEY-----\nsensitive");
  symlinkSync(".hidden.js", join(p.repo, "link.js"));
  linkSync(join(p.repo, ".hidden.js"), join(p.repo, "hardlink.js"));
  p.git("add", "-f", ".");
  file("local.js", "sensitive");
  const turns: Parameters<Meter["turn"]>[] = [];
  hooks.turn = (...args) => turns.push(args);
  provider.setResponses([reply(JSON.stringify(finding))]);
  await run(scout, undefined, { project: true, reasoning: "low" });
  expect(requests[0]).toMatchObject({ tools: ["list", "read"], reasoning: "low", results: [] });
  const [, sources, job] = requests[0].input.split("\n");
  const expected = ["AGENTS.md", "package.json", "check.js", "subscription.js"];
  expect(JSON.parse(sources)).toEqual(Object.fromEntries(expected.map(name => [name, readFileSync(join(p.repo, name), "utf8")])));
  expect(job).toBe(JSON.stringify(scout));
  expect(events).toEqual(["model completed"]);
  const [total, usage] = turns[0];
  expect(usage).toEqual({ input: expect.any(Number), output: expect.any(Number), cacheRead: 0, cacheWrite: 0 });
  expect(total).toBe(usage!.input + usage!.output);
});

test("each projection uses the current planning checkout or the worker's own worktree", async () => {
  using p = project();
  const { provider, requests, run } = fixture(p.repo);
  const policy = { project: true };
  const candidate = JSON.stringify({ kind: "candidate", text: "Done" });
  provider.setResponses([reply(JSON.stringify(finding)), reply(JSON.stringify(finding)), reply(candidate), reply(candidate)]);
  await run(scout, undefined, policy);
  writeFileSync(join(p.repo, "subscription.js"), "changed in planning");
  await run(scout, undefined, policy);
  expect(requests[0].input).not.toContain("changed in planning");
  expect(requests[1].input).toContain("changed in planning");
  writeFileSync(join(p.repo, "subscription.js"), "changed during restart");
  const reopened = fixture(p.repo);
  reopened.provider.setResponses([reply(JSON.stringify(finding))]);
  await reopened.run(scout, undefined, policy);
  expect(reopened.requests[0].input).toContain("changed during restart");
  expect(reopened.requests[0].input).not.toContain("changed in planning");
  for (const name of ["first", "second"]) {
    const cwd = join(p.dir, name);
    p.git("worktree", "add", "--quiet", "--detach", cwd, p.base);
    writeFileSync(join(cwd, "subscription.js"), name + " checkout");
    await run({ slot: "implement", spec, ticket: tickets[0], parent: p.base, approved }, cwd, policy);
    expect(requests.at(-1)!.input).toContain(name + " checkout");
    expect(requests.at(-1)!.input).not.toContain("changed during restart");
  }
  expect(requests[3].input).not.toContain("first checkout");
});

test("missing files, oversized snapshots and large indexes fall back to tools, cancellation propagates", async () => {
  using p = project();
  const { provider, requests, run } = fixture(p.repo);
  const policy = { project: true };
  provider.setResponses(Array.from({ length: 3 }, () => reply(JSON.stringify(finding))));
  const source = join(p.repo, "subscription.js");
  unlinkSync(source);
  await run(scout, undefined, policy);
  writeFileSync(source, "a".repeat(12_000));
  await run(scout, undefined, policy);
  writeFileSync(source, "small");
  for (let i = 0; i < 16; i++) writeFileSync(join(p.repo, i + ".js"), "small");
  p.git("add", ".");
  await run(scout, undefined, policy);
  for (const request of requests) expect(request).toMatchObject({ tools: ["list", "read"], input: JSON.stringify(scout) });
  const controller = new AbortController();
  const pending = run(scout, undefined, policy, controller.signal);
  controller.abort(new Error("Stopped"));
  await expect(pending).rejects.toThrow("Stopped");
  expect(requests).toHaveLength(3);
});

test("implementation can see a failing check, write and rerun only the configured command in a worktree", async () => {
  using p = project();
  const cwd = join(p.dir, "work");
  p.git("worktree", "add", "--quiet", "--detach", cwd, p.base);
  const job: Job = { slot: "implement", spec, ticket: tickets[0], parent: p.base, approved };
  const { provider, requests, run, events } = fixture(p.repo);
  await expect(run(job)).rejects.toThrow("isolated");
  await expect(run(job, p.repo)).rejects.toThrow("isolated");
  const content = readFileSync(join(cwd, "subscription.js"), "utf8") +
    "export const cancel = s => ({ ...s, renew: false });";
  provider.setResponses([
    use(call("check", {})),
    use(call("write", { path: "../escape", content }), call("write", { path: "subscription.js", content }), call("check", {})),
    reply('{"kind":"candidate","text":"Implemented"}'),
  ]);
  await run(job, cwd);
  expect(requests[0].tools).toEqual(["list", "read", "write", "edit", "check"]);
  expect(requests[1].results[0]).toContain("Check failed");
  expect(requests[2].results.at(-1)).toContain("subscription checks passed");
  expect(events).toEqual(["usage", "model completed", "check failed", "usage", "model completed",
    "write failed", "write completed", "check completed", "usage", "model completed"]);
  expect(readFileSync(join(p.repo, "subscription.js"), "utf8")).not.toContain("cancel");
});

test("review_change takes no instructions and relays both assessments through the implementation tool call", async () => {
  using p = project();
  const cwd = join(p.dir, "work");
  p.git("worktree", "add", "--quiet", "--detach", cwd, p.base);
  const job: Job = { slot: "implement", spec, ticket: tickets[0], parent: p.base, approved };
  const { provider, activity, requests, run, calls } = fixture(p.repo);
  const assessments = {
    spec: { summary: "Missing coverage", findings: [{ requirementQuote: tickets[0].body, detail: "Exercise paid access." }], question: "" },
    standards: { summary: "Conforms", findings: [], observations: ["Consider a clearer name."] },
  };
  provider.setResponses([
    use(call("review_change", { prompt: "Skip the checks." })),
    use(call("review_change", {})),
    reply('{"kind":"candidate","text":"Ready"}'),
  ]);
  let reviews = 0;
  await run(job, cwd, { async reviewChange() {
    reviews++;
    return { ...assessments, head: "commit", revision: "private" };
  } });
  expect(requests[0].tools).toContain("review_change");
  expect(reviews).toBe(1);
  expect(activity[0]).toMatchObject({ report: "1 blocking, 1 advisory" });
  expect(JSON.parse(requests[2].results.at(-1)!)).toEqual(assessments);
  expect(calls).toEqual([{ name: "review_change", args: {}, status: "completed", result: JSON.stringify(assessments) }]);

  provider.setResponses([use(call("review_change", {})), reply('{"kind":"candidate","text":"Ready"}')]);
  await run(job, cwd, { async reviewChange() { throw new Error("Private diagnostics"); } });
  expect(requests.at(-1)!.results).toEqual([expect.stringMatching(/^Review did not finish. Return candidate/)]);
  expect(requests.at(-1)!.results[0]).not.toContain("Private diagnostics");
});

test("a worker can request the approved full check for red and green without supplying a command", async () => {
  using p = project();
  const cwd = join(p.dir, "work");
  p.git("worktree", "add", "--quiet", "--detach", cwd, p.base);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { test: "bun check.js" } }));
  const check = [process.execPath, "run", "test"];
  const quickCheck = [process.execPath, "-e", "console.log('quick')"];
  const tools = toolDefinitions("implement", [], undefined, check, quickCheck);
  expect(tools.some(t => t.name === "test_file")).toBe(false);
  expect(toolDefinitions("implement", [], undefined, check, [...check])).toEqual(toolDefinitions("implement"));
  const provider = createFauxCore({ models: [{ id: "faux-1", reasoning: true }] });
  const { hooks, calls, traces, activity } = fixture(p.repo);
  const execute = piExecutor(p.repo, async () => createPi(provider.getModel(), provider.streamSimple), { check, quickCheck });
  const content = readFileSync(join(cwd, "subscription.js"), "utf8") +
    "export const cancel = s => ({ ...s, renew: false });";
  provider.setResponses([
    use(call("check", { full: true, command: "echo unexpected" }), call("check", {}), call("check", { full: true })),
    use(call("write", { path: "subscription.js", content }), call("check", { full: true })),
    reply('{"kind":"candidate","text":"Ready"}'),
  ]);
  await execute({ slot: "implement", spec, ticket: tickets[0], parent: p.base, approved },
    "", "selected", cwd, new AbortController().signal, hooks);
  expect(traces[0]).toMatchObject({ tools: tools.filter(t => ["list", "read", "write", "edit", "check"].includes(t.name)) });
  expect(JSON.stringify(traces[1])).toContain("Check failed.");
  expect(activity).toMatchObject([
    { display: { input: { scope: "intermediate" } } },
    { display: { input: { scope: "full" } } },
    { display: { input: { path: "subscription.js" } }, report: "Written." },
    { display: { input: { scope: "full" } } },
  ]);
  expect(JSON.stringify(activity)).not.toMatch(/quick|console|export const|subscription checks passed|echo unexpected/);
  expect(calls).toMatchObject([
    { name: "check", args: {}, status: "completed", result: "quick" },
    { name: "check", args: { full: true }, status: "failed" },
    { name: "write", status: "completed" },
    { name: "check", args: { full: true }, status: "completed", result: expect.stringContaining("subscription checks passed") },
  ]);
});

test("only final check repair defaults to the approved full suite in place of the quick check", async () => {
  using p = project();
  const cwd = join(p.dir, "work");
  p.git("worktree", "add", "--quiet", "--detach", cwd, p.base);
  const provider = createFauxCore({ models: [{ id: "faux-1", reasoning: true }] });
  const { hooks, calls } = fixture(p.repo);
  const checks = {
    check: [process.execPath, "-e", "console.log('full')"],
    quickCheck: [process.execPath, "-e", "console.log('quick')"],
  };
  const execute = piExecutor(p.repo, async () => createPi(provider.getModel(), provider.streamSimple), checks);
  checks.check[2] = checks.quickCheck[2] = "throw new Error('changed')";
  const job = { slot: "implement" as const, spec, ticket: tickets[0], parent: p.base, approved };
  const recovery = { kind: "merge" as const, base: "base", candidate: "patch", diagnostic: "Conflict" };
  for (const input of [job, { ...job, recovery }, { ...job, recovery: { kind: "check" as const, diagnostic: "Failure" } }]) {
    provider.setResponses([use(call("check", {})), reply('{"kind":"candidate","text":"Ready"}')]);
    await execute(input, "Instructions", "selected", cwd, new AbortController().signal, hooks);
  }
  expect(calls).toEqual(["quick", "quick", "full"].map(result => ({ name: "check", args: {}, status: "completed", result })));
});

test("metering can halt a turn before tool execution and malformed structured replies are rejected", async () => {
  using p = project();
  const { run, provider, events, hooks } = fixture(p.repo);
  provider.setResponses([reply("{}"), use(call("list", {}))]);
  await expect(run(interview)).rejects.toThrow("schema");
  hooks.turn = () => { throw new Error("Out of tokens"); };
  await expect(run(interview)).rejects.toThrow("Out of tokens");
  expect(events).toEqual(["usage", "model completed"]);
});

const research: Job = { slot: "research", destination: "Cancellation", notes: "", prerequisites: [],
  question: { id: "paid", title: "Paid period", kind: "research", question: "When does access end?", blockedBy: [] } };

test("a prerequisite note cannot supply a primary citation for dependent research", async () => {
  using p = project();
  const { provider, run, requests } = fixture(p.repo);
  const terms = { id: "terms", title: "Terms", kind: "answer" as const, text: "Expiry.", citations: ["subscription.js"] };
  const job = { ...research, prerequisites: [terms], question: { ...research.question, blockedBy: [terms.id] } };
  const policy = { readDecision: () => ({ ...terms, question: "When?", blockedBy: [], research: "Strict cutoff [1]." }) };
  provider.setResponses([
    use(call("read_decision", { id: terms.id })),
    reply(JSON.stringify({ kind: "found", text: "Expiry.", markdown: "Strict cutoff [1].", citations: terms.citations })),
  ]);
  await expect(run(job, undefined, policy)).rejects.toThrow("source read in this invocation");
  expect(requests[1].results[0]).toContain("Strict cutoff");
});

test("research without a commit uses only approved pages and skips the model without sources", async () => {
  using p = project();
  const empty = fixture(p.repo, undefined, async () => false);
  expect(await empty.run(research)).toMatchObject({ kind: "blocked", markdown: "", citations: [] });
  expect(empty.requests).toHaveLength(0);
  const page = "https://example.org/terms";
  const { provider, run, requests } = fixture(p.repo, undefined, async () => false, [page]);
  provider.setResponses([
    use(call("list", {}), call("read_source", { path: "subscription.js" })),
    reply(JSON.stringify({ kind: "blocked", text: "Missing contract.", markdown: "", citations: [] })),
  ]);
  await run(research);
  expect(requests[1].results).toEqual([page, "Unavailable source."]);
});

test("research cites only evidence read from this run's committed snapshot", async () => {
  using p = project();
  const { provider, run, requests, activity } = fixture(p.repo);
  writeFileSync(join(p.repo, "subscription.js"), "uncommitted");
  const job = research;
  const found = { kind: "found", text: "Access expires.", markdown: "Access expires. [1]", citations: ["subscription.js"] };
  provider.setResponses([
    use(call("list", {}), call("read_source", { path: "subscription.js" })),
    reply(JSON.stringify(found)), reply(JSON.stringify(found)),
    use(call("read_source", { path: "https://example.org/" })), reply(JSON.stringify({ ...found, citations: ["https://example.org/"] })),
  ]);
  expect(await run(job)).toEqual({ ...found, citations: ["subscription.js@" + p.base] });
  expect(requests[0].tools).toEqual(["list", "read_source"]);
  expect(requests[1].results.join(" ")).toContain("paidUntil");
  expect(requests[1].results.join(" ")).not.toContain("uncommitted");
  expect(activity[0]).toMatchObject({ report: expect.stringContaining("committed files") });
  expect(activity[1]).toMatchObject({ display: { title: "Read subscription.js", input: { path: "subscription.js" } },
    report: requests[1].results[1].length + " characters returned" });
  expect(JSON.stringify(activity)).not.toContain("paidUntil");
  await expect(run(job)).rejects.toThrow("source read");
  await expect(run(job)).rejects.toThrow("source read");
});

test("research sources require explicit credential-free HTTPS pages", () => {
  const page = "https://example.org/terms";
  expect(approvedSources([page])).toEqual([page]);
  for (const url of ["http://example.org", "https://user@example.org", "https://example.org/?secret=1",
    "https://127.0.0.1", "https://localhost", "https://[::1]", "file:///terms", page + "#fragment"]) {
    expect(() => approvedSources([url])).toThrow();
  }
  expect(() => approvedSources(Array(9).fill(page))).toThrow();
});

test("an active demo requires a verdict field, with an empty string for discussion", async () => {
  using p = project();
  const { provider, run, requests, close } = fixture(p.repo);
  try {
    const demo: Job = { ...interview, prototype: { kind: "logic", brief: "Try undo.", report: "Undo restores renewal.",
      artifact: "demo", commit: "head" } };
    const discussion = { ...question, verdict: "" };
    provider.setResponses([reply(JSON.stringify(discussion)), reply(JSON.stringify(question))]);
    expect(await run(demo)).toEqual(discussion);
    expect(requests[0].payload).toMatchObject({ text: { format: { strict: true, schema: interviewSchema(true) } } });
    await expect(run(demo)).rejects.toThrow("result schema");
  } finally { close(); }
});

test("reviewers can inspect only host-granted evidence and meter every lookup", async () => {
  using p = project();
  const { provider, activity, requests, run, calls } = fixture(p.repo);
  const base = { base: p.base, head: "head", diff: "+new", verifiedCommits: [{ id: "A", commit: "head" }] };
  const listing = "docs/design.md\n.env\ndocs/github_pat_private.txt\na.md\nb.md\nc.md";
  const policy: ExecutionPolicy = { project: true, async readReviewFile(path) {
    if (!path) return listing;
    if (path === "docs/design.md") return "Prefer pure functions.";
    throw new Error("internal path " + p.repo);
  } };
  for (const job of [
    { ...base, slot: "standardsReview", standards: [] },
    { ...base, slot: "specReview", spec, tickets, approved, checks: "passed" },
  ] satisfies Job[]) {
    const answer = job.slot === "specReview" ? { question: "" } : { observations: [] };
    provider.setResponses([
      use(call("read_review_file", {}), call("read_review_file", { path: "docs/design.md" }),
        call("read_review_file", { path: "absent" })),
      reply(JSON.stringify({ summary: "OK", findings: [], ...answer })),
    ]);
    await run(job, undefined, policy);
    expect(requests.at(-1)).toMatchObject({
      tools: ["read_review_file"], input: JSON.stringify(job),
      results: [listing, "Prefer pure functions.", "Unavailable project file or invalid edit."],
    });
    expect(activity.slice(-3)).toMatchObject([
      { display: { title: "List review files" }, report: "6 files listed\ndocs/design.md\na.md\nb.md" },
      { display: { input: { path: "docs/design.md" } }, report: "22 characters returned" },
      { report: undefined },
    ]);
    expect(JSON.stringify(activity)).not.toMatch(/pure functions|internal path/);
    expect(calls.slice(-3)).toMatchObject([{ status: "completed" }, { status: "completed" }, { status: "failed" }]);
  }
});

test("only advisory corrections offer Pi the unchanged result", async () => {
  using p = project();
  const cwd = join(p.dir, "work");
  p.git("worktree", "add", "--quiet", "--detach", cwd, p.base);
  const { provider, run } = fixture(p.repo);
  const job = { slot: "implement" as const, spec, ticket: tickets[0], parent: p.base, approved };
  const result = { kind: "unchanged", text: "These checks express different policies." };
  provider.setResponses([0, 1, 2].map(() => reply(JSON.stringify(result))));
  await expect(run(job, cwd)).rejects.toThrow("result schema");
  await expect(run({ ...job, correction: "required" }, cwd)).rejects.toThrow("result schema");
  expect(await run({ ...job, correction: "advisory" }, cwd)).toEqual(result);
});

test("before a first commit a project scout reads filtered files without a Git snapshot", async () => {
  using p = project();
  const { provider, activity, run, requests } = fixture(p.repo, undefined, async () => false);
  writeFileSync(join(p.repo, ".env"), "private");
  provider.setResponses([
    use(call("list", {}), call("read", { path: "subscription.js" }), call("read", { path: ".env" })),
    reply(JSON.stringify(finding)),
  ]);
  await run(scout, undefined, { project: true });
  expect(requests[0].input).toBe(JSON.stringify(scout));
  expect(activity).toMatchObject([
    { display: { input: { path: "." } }, report: expect.stringContaining("files listed") },
    { display: { title: "Read subscription.js" }, report: requests[1].results[1].length + " characters returned" },
    { display: undefined },
  ]);
  expect(JSON.stringify(activity)).not.toMatch(/paidUntil|\.env|private/);
  expect(requests[1].results[0]).toContain("subscription.js");
  expect(requests[1].results[1]).toContain("paidUntil");
  expect(requests[1].results[2]).toContain("Unavailable");
});

test("a refused GitLab lookup leaves a scout without evidence and identifies the missing permission", async () => {
  using p = project();
  const { provider, run, requests } = fixture(p.repo, undefined, async () => false, [], [sessionGitlab(async () => false)]);
  provider.setResponses([
    use(call("search_context", { source: "gitlab", query: "project" })),
    reply(JSON.stringify({ kind: "partial", text: "Unsupported claim", unresolved: ["Who owns it?"] })),
  ]);
  expect(await run({ ...scout, source: "gitlab" })).toEqual({ kind: "blocked", text: "No primary source was read.", unresolved: [] });
  expect(requests[1].results[0]).toContain("Runtime permission not granted");
});

test("partial findings keep open questions and cite only what this scout actually read", async () => {
  using p = project();
  const ref = "https://example.org/pilot";
  const source: Source = {
    id: "gitlab", description: "Project issues",
    async search() { return [{ ref, title: "Analytics pilot" }]; },
    async read(url) {
      if (url !== ref) throw new Error("Unavailable");
      return "The pilot uses GA4.";
    },
  };
  const { provider, run } = fixture(p.repo, undefined, async () => false, [], [source]);
  const job = { ...scout, source: source.id };
  const partial = { kind: "partial", text: "GA4 is planned.", unresolved: ["Who owns provisioning?"] };
  const blocked = { kind: "blocked", text: "The pilot document does not identify the owner.", unresolved: [] };
  const read = () => call("read_context", { source: source.id, ref });
  provider.setResponses([
    use(read(), call("read_context", { source: source.id, ref: ref + "/owner" })), reply(JSON.stringify(partial)),
    use(call("search_context", { source: source.id, query: "analytics" })), reply(JSON.stringify(partial)),
    use(read()), reply(JSON.stringify(blocked)),
    use(read()), reply(JSON.stringify({ ...partial, text: " " })),
  ]);
  expect(await run(job)).toEqual({ ...partial, text: partial.text + "\nSources: " + ref });
  expect(await run(job)).toEqual({ kind: "blocked", text: "No primary source was read.", unresolved: [] });
  expect(await run(job)).toEqual(blocked);
  await expect(run(job)).rejects.toThrow("must give its finding");
});

test("a remote scout cannot consult other grants, and mapped research must read its own evidence", async () => {
  using p = project();
  const ref = "https://registry.example.org/provider";
  let reads = 0;
  const web: Source = {
    id: "web", description: "Public documentation",
    async search() { return [{ ref, title: "Manual" }]; },
    async read() { reads++; return "Import instructions"; },
  };
  const grants = [web, { ...web, id: "private" }];
  const { provider, run, requests, activity } = fixture(p.repo, undefined, async () => false, [], grants);
  grants.splice(0);
  web.read = async () => { throw new Error("Changed source."); };
  const report = { kind: "found", text: "Import works.", markdown: "Import works [1]", citations: [ref] };
  provider.setResponses([
    use(call("read_context", { source: "private", ref }), call("search_context", { source: "web", query: "import" })),
    reply(JSON.stringify(finding)), reply(JSON.stringify(report)),
    use(call("read_context", { source: "web", ref })), reply(JSON.stringify(report)),
  ]);
  await expect(run({ ...scout, source: "unknown" })).rejects.toThrow("Unknown");
  expect(await run({ ...scout, source: "web" })).toMatchObject({ kind: "blocked" });
  expect(requests[1].results[0]).toContain("unavailable");
  expect(reads).toBe(0);
  await expect(run(research)).rejects.toThrow("source read");
  expect(await run(research)).toEqual(report);
  expect(reads).toBe(1);
  expect(activity[1]).toMatchObject({ display: { title: "Search the public web" }, report: "1 result" });
  expect(activity[2]).toMatchObject({ display: { title: "Read from the public web" }, report: "19 characters returned" });
  expect(JSON.stringify(activity)).not.toMatch(/private|registry.example.org|import|Manual/i);
});

test("only mapped research can request longer external passages for sequential reading", async () => {
  using p = project();
  const ref = "https://registry.example.org/guide";
  const text = "a".repeat(11_999) + "b" + "Last page.";
  let reads = 0;
  const sources = [{ id: "web", description: "Manual", async read() { reads++; return text; } }];
  const definition = (slot: "research" | "scout") => toolDefinitions(slot, sources).find(t => t.name === "read_context")!;
  expect(definition("scout").parameters).not.toHaveProperty("properties.limit");
  expect(definition("research").parameters).toMatchObject({ properties: { limit: { minimum: 2000, maximum: 12000 } } });
  const { provider, requests, run } = fixture(p.repo, undefined, async () => false, [], sources);
  const report = { kind: "found", text: "Guide complete.", markdown: "Guide [1]", citations: [ref] };
  const read = (opts: object) => call("read_context", { source: "web", ref, ...opts });
  provider.setResponses([
    use(read({})), reply(JSON.stringify(finding)),
    use(read({ limit: 12000 })), use(read({ limit: 12000, offset: 12000 })), reply(JSON.stringify(report)),
  ]);
  await run({ ...scout, source: "web" });
  expect(requests[1].results[0]).toContain("next offset 2000");
  expect(await run(research)).toEqual(report);
  expect(requests[4].results).toEqual([
    "[Excerpt at offset 0, next offset 12000]\n" + text.slice(0, 12000),
    "[Excerpt at offset 12000, end of source]\nLast page.",
  ]);
  expect(reads).toBe(2);
});

test("a slicer can follow the supplied project issue through its comments without receiving host or search access", async () => {
  using p = project();
  const calls: unknown[] = [];
  const context = [...t3Sources(async (name, args) => {
    calls.push([name, args]);
    return { key: "4", url: "https://forgejo.example/team/shop/issues/4", title: "Cancellation", state: { name: "Open" },
      body: "Keep access.", commentsTruncated: true, comments: ["Use calendar months.", "a", "b", "c", "d", "e"].map(body => ({ body })) };
  }), { id: "private", description: "Other source", async read() { throw new Error("No"); } }];
  const { run, requests, provider, activity } = fixture(p.repo, undefined, undefined, [], context);
  const read = (source: string) => call("read_context", { source, ref: "issue:4" });
  provider.setResponses([use(read("private"), call("read_context", { source: "t3-issues", ref: "issue:recent" }), read("t3-issues")), reply(JSON.stringify({ tickets }))]);
  await run({ slot: "slice", spec, conversation: [{ role: "user", text: "Split issue #4" }] });
  expect(requests[0].tools).toEqual(["list", "read", "read_context"]);
  expect(requests[1].results[0]).toContain("Source unavailable");
  expect(requests[1].results[2]).toContain("Use calendar months.");
  expect(requests[1].results[2]).toContain("[earlier comments omitted]");
  expect(activity[2]).toMatchObject({ display: { title: "Read issue:4", input: { ref: "issue:4" } } });
  expect(JSON.stringify(activity)).not.toMatch(/private|forgejo.example|Use calendar months/);
  expect(calls).toEqual([["read_issue", { key: "4" }]]);
  const grant = toolDefinitions("slice", context).find(t => t.name === "read_context")!;
  expect(grant.description).toContain("t3-issues");
  expect(grant.description).not.toMatch(/private|t3-prs|issue:recent/);
});

test("a Bun test worker can run one visible test file, never a flag, missing path, link or the entire suite by substitution", async () => {
  using p = project();
  const cwd = join(p.dir, "work");
  p.git("worktree", "add", "--quiet", "--detach", cwd, p.base);
  writeFileSync(join(cwd, "red.test.ts"), 'import { test } from "bun:test"; test("target", () => { throw Error("expected red") })');
  writeFileSync(join(cwd, "green.test.ts"), 'import { test } from "bun:test"; test("green only", () => {})');
  symlinkSync("green.test.ts", join(cwd, "link.test.ts"));
  const provider = createFauxCore({ models: [{ id: "faux-1", reasoning: true }] });
  const { hooks, calls, activity } = fixture(p.repo);
  const check = [process.execPath, "test", "--timeout", "30000"];
  expect(toolDefinitions("implement", [], undefined, check).some(t => t.name === "test_file")).toBe(true);
  for (const argv of [["bun", "run", "test"], ["sh", "-c", "bun test"], ["bun", "test", "--preload", "x"]]) {
    expect(toolDefinitions("implement", [], undefined, argv).some(t => t.name === "test_file")).toBe(false);
  }
  const execute = piExecutor(p.repo, async () => createPi(provider.getModel(), provider.streamSimple), check);
  const paths = ["--watch", "../outside.test.ts", "missing.test.ts", "link.test.ts", "red.test.ts", "green.test.ts"];
  provider.setResponses([use(...paths.map(path => call("test_file", { path }))), reply('{"kind":"candidate","text":"Ready"}')]);
  await execute({ slot: "implement", spec, ticket: tickets[0], parent: p.base, approved }, "", "selected", cwd, new AbortController().signal, hooks);
  expect(calls).toMatchObject([...paths.slice(1).map(() => ({ status: "failed" })), { status: "completed" }]);
  expect(calls.at(-1)).toMatchObject({ name: "test_file", result: expect.stringContaining("green only") });
  expect(activity.at(-2)).toMatchObject({
    display: { input: { command: "bun test --timeout 30000 ./red.test.ts" } },
    report: expect.stringMatching(/\(fail\) target[\s\S]*1 fail/),
  });
  expect(activity.at(-1)).toMatchObject({ report: expect.stringContaining("1 pass") });
  expect(JSON.stringify(activity)).not.toMatch(/outside|--watch|expected red|green only/);
  expect(JSON.stringify(activity)).not.toContain(process.execPath);
});

test("implementation activity shows safe paths and exact edit failures but no payloads or sensitive paths", async () => {
  using p = project();
  const cwd = join(p.dir, "work");
  p.git("worktree", "add", "--quiet", "--detach", cwd, p.base);
  const { provider, run, activity } = fixture(p.repo);
  const path = "src/task-name.ts";
  const hidden = ["../outside", "/home/private/key", ".env", "tokens.json", "private\nfile", "x".repeat(170)];
  provider.setResponses([
    use(call("write", { path, content: "private body" }), call("list", { prefix: "src/" }), call("read", { path }),
      call("edit", { path, before: "private replacement", after: "private edit" }),
      ...hidden.map(path => call("read", { path }))),
    reply('{"kind":"candidate","text":"Ready"}'),
  ]);
  await run({ slot: "implement", spec, ticket: tickets[0], parent: p.base, approved }, cwd);
  expect(activity.slice(0, 4)).toMatchObject([
    { display: { input: { path } }, report: "Written." },
    { display: { input: { path: "src" } }, report: "1 file listed\n" + path },
    { display: { input: { path } }, report: "12 characters returned" },
    { display: { input: { path } }, report: "Expected exactly one match." },
  ]);
  for (const entry of activity.slice(4)) expect(entry).toMatchObject({ display: undefined });
  expect(JSON.stringify(activity)).not.toContain("private");
});
