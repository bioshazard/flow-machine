import { loadProjectContextFiles, loadSkills } from "@earendil-works/pi-coding-agent";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// Pi follows directory links recursively. Bound the walk before handing Pi
// individual files, including installs linked across the two skill trees.
function skillFiles(root: string) {
  const files: string[] = [];
  const seen = new Set([root]);
  function visit(dir: string) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return;
    const real = realpathSync(dir);
    if (seen.has(real) || !inside(root, real)) return;
    seen.add(real);
    const file = join(dir, "SKILL.md");
    if (existsSync(file) && statSync(file).isFile()) {
      if (inside(root, realpathSync(file))) files.push(file);
      return; // A skill's own examples and references aren't more skills.
    }
    for (const name of readdirSync(dir).sort()) {
      if (!name.startsWith(".") && name !== "node_modules") visit(join(dir, name));
    }
  }
  visit(join(root, ".agents", "skills"));
  visit(join(root, ".pi", "skills"));
  return files;
}

export const discover: typeof import("./index").discover = (root, cwd = ".") => {
  root = realpathSync(root);
  const dir = resolve(root, cwd);
  const target = inside(root, dir) && realpathSync(dir);
  if (!target || !inside(root, target) || !statSync(target).isDirectory()) {
    throw new Error(`Expected a directory inside the workspace: ${cwd}`);
  }
  const scope = { cwd: target, agentDir: root };
  // Pi also reads ancestors above the worktree. Only return workspace guidance.
  const agents = loadProjectContextFiles(scope)
    .filter(({ path }) => inside(root, path) && inside(root, realpathSync(path)))
    .map(({ path }) => relative(root, path));
  const { skills, diagnostics } = loadSkills({ ...scope, includeDefaults: false, skillPaths: skillFiles(root) });
  for (const { collision } of diagnostics) {
    if (!collision) continue;
    const { name, winnerPath, loserPath } = collision;
    throw new Error(`Ambiguous skill "${name}": ${relative(root, winnerPath)} and ${relative(root, loserPath)}`);
  }
  return {
    agents,
    skills: skills.map(({ name, filePath, description, disableModelInvocation }) => ({
      name, path: relative(root, filePath), description, disableModelInvocation,
    })),
  };
};
