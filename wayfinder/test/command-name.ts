// Read the command a person actually saw. Neither derive the name from a
// digest nor accept a partial match that could hide a suffix or a raw ID.
export function commandName(text: string, command: "init" | "review save" | "review discard" | "tests" | "ticket" | "plan" | "build") {
  const name = text.match(new RegExp("`/" + command + " ([a-z]+-[a-z]+(?:-[0-9]+)?)`"))?.[1];
  if (!name) throw new Error("Missing named /" + command + " command in " + text);
  return name;
}
