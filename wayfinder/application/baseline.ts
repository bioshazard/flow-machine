import type { Ports, State } from "./ports.ts";

// Keep the pending work and transcript at the step that first needs a tree.
// Setup permission covers only this effort and never doubles as build approval.
export async function pauseForBaseline(ports: Ports, s: State,
  save: (state: State, history?: string | null) => State, history?: string | null) {
  const kind = await ports.git.baseline();
  if (kind === "ready") return;
  if (s.base || s.previous || s.head || s.approved) throw new Error("Restore the original Git project before continuing.");
  if (kind === "needsCommit") {
    return save({ ...s, setup: { kind },
      message: "This folder already contains work. Make your own first Git commit with the files you want included, then use /resume." }, history);
  }
  const id = ports.revision(["initialize", ports.project, kind, s.phase, s.conversation]);
  const action = kind === "uninitialized" ? "Initialize Git and create" : "Create";
  const purpose = s.phase === "assigning" ? "prepare the proposal" :
    s.phase === "drafting" || s.phase === "mapped" ? "draft the spec" : "prepare the prototype";
  const message = "I need a Git commit to " + purpose + ". " + action + " an empty first commit in `" +
    ports.project.root + "`? This won't add files, approve a build or publish anything.";
  return save({ ...s, setup: { kind, id }, message }, history);
}
