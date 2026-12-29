import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

type Graph = Map<string, Set<string>>;

function edge(graph: Graph, from: string, to: string) {
  if (!graph.has(from)) graph.set(from, new Set());
  graph.get(from)!.add(to);
}

function checkCycles(graph: Graph, kind: string) {
  const done = new Set<string>();
  const path: string[] = [];
  function visit(name: string) {
    if (done.has(name)) return;
    const start = path.indexOf(name);
    if (start !== -1) {
      throw new Error(`${kind} cycle: ${[...path.slice(start), name].join(" -> ")}`);
    }
    path.push(name);
    for (const target of graph.get(name) ?? []) visit(target);
    path.pop();
    done.add(name);
  }
  for (const name of graph.keys()) visit(name);
}

function isModuleLoader(expression: ts.Expression) {
  if (expression.kind === ts.SyntaxKind.ImportKeyword) return true;
  if (ts.isIdentifier(expression)) return expression.text === "require";
  return ts.isPropertyAccessExpression(expression) && expression.name.text === "require" &&
    ts.isMetaProperty(expression.expression) && expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword;
}

// Walk the syntax tree before transpilation so type-only dependencies count too.
function imports(source: ts.SourceFile) {
  const names = new Set<string>();
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) names.add(node.moduleSpecifier.text);
    } else if (ts.isExternalModuleReference(node) && ts.isStringLiteralLike(node.expression)) {
      names.add(node.expression.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
      names.add(node.argument.literal.text);
    } else if (ts.isCallExpression(node) && isModuleLoader(node.expression)) {
      const arg = node.arguments[0];
      if (!arg || !ts.isStringLiteralLike(arg)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        throw new Error(`${source.fileName}:${line + 1} needs a literal import path to check the DAG.`);
      }
      names.add(arg.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return names;
}

const testFile = /\.(test|spec)\.[cm]?[jt]sx?$|(?:^|\/)wayfinder\/test\//;
const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

const core = "lib/runshape/core/index.ts";
const sdk = "lib/runshape/sdk/index.ts";
const runshapeImports = new Map([
  ["core", ["node:crypto"]],
  ["prompts", [core]],
  ["sdk", [core]],
  ["eval", [sdk]],
  ["sqlite", [core, "bun:sqlite"]],
  ["source", [core, "node:fs", "node:path"]],
  ["xstate", [core, sdk, "xstate"]],
  ["pi", [core, sdk, "lib/pi.ts", "@earendil-works/pi-agent-core"]],
]);

function checkRunshape(from: string, to: string) {
  const pkg = (path: string) => path.startsWith("lib/runshape/") ? path.split("/")[2] : undefined;
  const source = pkg(from);
  const target = pkg(to);
  if (to.startsWith("scripts/") || (target === "prompts" && source !== target)) {
    throw new Error(`Resolve prompt recipes in authoring scripts before execution: ${from} -> ${to}`);
  }
  if (source === target) return;
  if (target && to !== `lib/runshape/${target}/index.ts`) {
    throw new Error(`Use the Runshape package index.ts: ${from} -> ${to}`);
  }
  if (source && !runshapeImports.get(source)?.includes(to)) {
    throw new Error(`Disallowed Runshape dependency: ${from} -> ${to}`);
  }
  if (target && to !== core && to !== sdk && from.startsWith("lib/")) {
    throw new Error(`Wire Runshape adapters in examples: ${from} -> ${to}`);
  }
}

const sessionContract = "lib/agent-session.ts";
function checkSession(from: string, to: string, external: boolean) {
  const adapter = (path: string) => path.match(/^lib\/(acp|pi-rpc)\//)?.[1];
  const source = adapter(from);
  const target = adapter(to);
  if (target && source !== target) {
    if (to !== `lib/${target}/index.ts`) throw new Error(`Use the session adapter index.ts: ${from} -> ${to}`);
    if (from.startsWith("lib/")) throw new Error(`Wire session adapters in examples: ${from} -> ${to}`);
  }
  if (source) {
    if (!external && (source === target || to === sessionContract)) return;
    if (external && to.startsWith("node:")) return;
    if (external && source === "pi-rpc" && to === "bun") return;
    if (external && source === "acp" && ["@agentclientprotocol/sdk", "@agentclientprotocol/sdk/experimental/v2"].includes(to)) return;
  } else if (from !== sessionContract) return;
  throw new Error(`Disallowed session dependency: ${from} -> ${to}`);
}

function checkLibrary(from: string, to: string, external: boolean) {
  const link = `${from} -> ${to}`;
  if (!external && (!to.startsWith("lib/") || testFile.test(to))) {
    throw new Error(`Library depends on non-library code: ${link}`);
  }
  if (!from.includes("/adapters/") && !external && to.includes("/adapters/")) {
    throw new Error(`Only adapters may depend on adapters inside lib: ${link}`);
  }
  if (from.startsWith("lib/context/") && (from === "lib/context/index.ts" ||
    !(to === "lib/context/index.ts" || (external && to.startsWith("node:"))))) {
    throw new Error(`Context readers depend only on the source port and platform: ${link}`);
  }
  if (from.startsWith("lib/subagents/") && !from.includes("/adapters/") &&
      (external || !to.startsWith("lib/subagents/"))) {
    throw new Error(`Subagent core must stay self-contained: ${link}`);
  }
}

const wayfinder = "wayfinder/";
const schema = "@earendil-works/pi-schema";
function checkWayfinder(from: string, to: string, external: boolean) {
  const source = from.slice(wayfinder.length);
  const target = !external && to.startsWith(wayfinder) ? to.slice(wayfinder.length) : "";
  const domain = target.startsWith("domain/");
  const application = target.startsWith("application/");
  const library = !external && to.startsWith("lib/");
  if (!testFile.test(to)) {
    if (source === "compose.ts" || source === "cli.ts") {
      if (external || library || target) return;
    } else if (source.startsWith("domain/")) {
      if (domain || (external && to === schema)) return;
    } else if (source.startsWith("application/")) {
      if (domain || application || (external && to === "xstate")) return;
    } else if (source.startsWith("adapters/")) {
      if (source === "adapters/pi.ts" && target.startsWith("adapters/pi/")) return;
      if (source === "adapters/acp.ts" && target.startsWith("adapters/acp/")) return;
      if (domain || application || external || library || target === "adapters/check.ts") return;
    } else if (source === "recipes.ts") {
      if (domain) return;
    } else if (source === "release.ts") {
      if (target === "recipes.ts") return;
      if (domain || application || [core, sdk, "lib/runshape/source/index.ts", schema, "node:fs", "node:path"].includes(to)) return;
    }
  }
  throw new Error(`Disallowed Wayfinder dependency: ${from} -> ${to}`);
}

function compilerOptions(root: string) {
  const config = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
  if (config.error) throw new Error(String(config.error.messageText));
  return ts.parseJsonConfigFileContent(config.config, ts.sys, root).options;
}

export function checkImports(root = resolve(import.meta.dir, "..")) {
  root = realpathSync(root);
  const options = compilerOptions(root);
  const files: Graph = new Map();
  const packages: Graph = new Map();
  const label = (path: string) => relative(root, path).split(sep).join("/");
  const includes = ["lib/**/*", "examples/**/*", wayfinder + "**/*"];
  const sources = ts.sys.readDirectory(root, extensions, ["**/node_modules/**", "examples/pi-acp/dist/**"], includes)
    .filter(path => !testFile.test(path));

  for (const path of sources) {
    const from = label(path);
    const source = ts.createSourceFile(from, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
    for (const spec of imports(source)) {
      const target = ts.resolveModuleName(spec, path, options, ts.sys).resolvedModule;
      if (!target && (spec.startsWith(".") || isAbsolute(spec))) throw new Error(`${from} cannot resolve ${spec}`);
      const external = !target || target.isExternalLibraryImport === true;
      const to = external ? spec : label(realpathSync(target.resolvedFileName));
      if (!from.startsWith(wayfinder) && (to.startsWith(wayfinder) || to === "wayfinder")) {
        throw new Error(`Wayfinder is private: ${from} -> ${to}`);
      }
      checkRunshape(from, to);
      checkSession(from, to, external);
      if (from.startsWith("examples/")) continue;
      if (from.startsWith(wayfinder)) checkWayfinder(from, to, external);
      else checkLibrary(from, to, external);
      if (external) continue;
      edge(files, from, to);
      if (dirname(from) !== dirname(to)) edge(packages, dirname(from), dirname(to));
    }
  }
  checkCycles(files, "File");
  checkCycles(packages, "Package");
  return sources.length;
}

if (import.meta.main) {
  try {
    console.log(`Import boundaries OK (${checkImports()} files).`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
