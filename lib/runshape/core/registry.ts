import { canonical, digest } from "./digest.ts";
import { labels } from "./labels.ts";
import { loadSkillTool, validateSkillCatalog } from "./prompt.ts";
import { reasoningLevels, type Composition, type Harness, type Pin, type Registry, type Storage } from "./types.ts";
import { executionLifetime, fields, limit, modelPolicy, names, text, validateInheritance, validateTools } from "./validation.ts";

const schema = "runshape.composition/v1";
const harnessSchema = "runshape.harness/v1";
// Only the storage format changes. Pins and evidence still identify the
// resolved v1 composition, including the complete contents of every harness.
const manifestSchema = "runshape.composition/v2";

export function compositionId(value: Composition) {
  const id = digest({ schema, value });
  validate(value);
  return id;
}

export function harnessId(harness: Harness) {
  const id = digest({ schema: harnessSchema, harness });
  validateHarness(harness);
  return id;
}

function reference(id: string) {
  if (typeof id !== "string" || !/^sha256:[0-9a-f]{64}$/.test(id)) throw new Error("Expected a SHA-256 content reference.");
}

function validateHarness(h: Harness) {
  fields(h, ["input", "output", "result", "gate", "resources", "instructions", "agents", "model", "reasoning", "promptCache",
    "context", "projection", "skills", "skillCatalog", "tools", "delegates", "limits"]);
  text(h.instructions);
  [h.input, h.output, h.result, h.gate].forEach(reference);
  if (h.resources !== undefined) reference(h.resources);
  modelPolicy(h.model);
  if (h.reasoning !== undefined && !reasoningLevels.includes(h.reasoning)) throw new Error("Invalid reasoning level.");
  if (h.promptCache !== undefined && h.promptCache !== "process") throw new Error("Invalid prompt cache scope.");
  validateInheritance(h.context);
  if (h.projection !== undefined) {
    names(h.projection);
    if (!h.projection.length) throw new Error("Omit an empty harness projection.");
  }
  validateTools(h.tools);
  if (h.agents !== undefined) names(h.agents);
  names(h.skills);
  names(h.delegates);
  fields(h.limits, ["wallMs", "tokens", "toolCalls", "tokenAccounting"]);
  if (h.limits.tokenAccounting !== undefined && h.limits.tokenAccounting !== "exclude-cache-reads") {
    throw new Error("Invalid token accounting.");
  }
  limit(h.limits.wallMs, 1, 2_147_483_647);
  limit(h.limits.tokens);
  limit(h.limits.toolCalls, 0);
  validateSkillCatalog(h);
  if (h.skillCatalog?.some(s => s.mode === "available")) {
    const reader = h.tools.find(t => t.name === loadSkillTool.name)!;
    if (!h.limits.toolCalls || canonical(reader.parameters) !== canonical(loadSkillTool.parameters)) {
      throw new Error("Available skills require matching load_skill parameters and a positive tool call budget.");
    }
  }
}

function validateRecord(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a record of named entries.");
  }
}

function validate(value: Composition) {
  fields(value, ["graph", "bindings", "limits", "segmentation"]);
  const { graph, bindings, limits, segmentation } = value;
  fields(graph, ["artifact", "lock", "entrypoint", "slots", "execution"]);
  fields(limits, ["wallMs", "transitions", "artifacts"]);
  reference(graph.artifact);
  reference(graph.lock);
  text(graph.entrypoint);
  text(segmentation);
  limit(limits.wallMs, 1, 2_147_483_647);
  limit(limits.transitions);
  limit(limits.artifacts, 0);
  validateRecord(graph.slots);
  if (graph.execution !== undefined) {
    validateRecord(graph.execution);
    for (const step of Object.keys(graph.execution)) executionLifetime(graph, step);
  }
  validateRecord(bindings);
  const slots = Object.keys(graph.slots);
  if (slots.length !== Object.keys(bindings).length || slots.some(k => !Object.hasOwn(bindings, k))) {
    throw new Error("Bindings must match the graph slots exactly.");
  }
  for (const key of slots) {
    const h = bindings[key];
    const slot = graph.slots[key];
    text(key);
    fields(slot, ["input", "result"]);
    validateHarness(h);
    if (slot.input !== h.input || slot.result !== h.result) throw new Error(`Incompatible contracts for ${key}.`);
  }
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

export function registry(store: Storage): Registry {
  function readOne(key: string): string | undefined {
    const rows = store.read(key);
    if (rows.length > 1) throw new Error(`Release integrity check failed: duplicate ${key}.`);
    return rows[0];
  }

  function recordSource(id: string, source: string) {
    const key = "source:" + id;
    if (!store.read(key).includes(source)) store.append(key, source);
  }

  // Called inside the publisher's transaction, including for inline bindings.
  function internHarness(harness: Harness, source: string) {
    const id = harnessId(harness);
    const raw = canonical({ schema: harnessSchema, harness });
    const key = "harness:" + id;
    const existing = readOne(key);
    if (existing === undefined) store.append(key, raw);
    else if (existing !== raw) throw new Error("Immutable harness already exists.");
    recordSource(id, source);
    return id;
  }

  function loadHarness(id: string): Harness {
    text(id);
    const raw = readOne("harness:" + id);
    if (raw === undefined) throw new Error(`Unknown harness ${id}.`);
    const release = JSON.parse(raw);
    if (release?.schema !== harnessSchema || harnessId(release.harness) !== id ||
        canonical({ schema: harnessSchema, harness: release.harness }) !== raw) {
      throw new Error("Harness integrity check failed.");
    }
    return freeze(release.harness);
  }

  function resolve(id: string, raw: string): Composition {
    const release = JSON.parse(raw);
    if ((release?.schema !== schema && release?.schema !== manifestSchema) ||
        canonical({ schema: release.schema, value: release.value }) !== raw) {
      throw new Error("Composition integrity check failed.");
    }
    const value = release.value;
    if (release.schema === manifestSchema) {
      const refs: Record<string, string> = value.bindings;
      validateRecord(refs);
      value.bindings = Object.fromEntries(Object.entries(refs).map(([slot, ref]) => [slot, loadHarness(ref)]));
    }
    if (compositionId(value) !== id) throw new Error("Composition integrity check failed.");
    return value;
  }

  function load(id: string): Composition {
    const raw = readOne("release:" + id);
    if (raw === undefined) throw new Error(`Unknown composition ${id}.`);
    return freeze(resolve(id, raw));
  }

  const lifecycle = labels(store, load);

  function resume(process: string): Pin {
    const raw = readOne("pin:" + process);
    if (!raw) throw new Error("Unknown process.");
    const pin: Pin = JSON.parse(raw);
    const { snapshot, ...selection } = pin;
    if (process !== pin.process || snapshot !== digest(selection)) throw new Error("Pin integrity check failed.");
    load(pin.composition);
    return Object.freeze(pin);
  }

  return {
    loadHarness, load, resume, ...lifecycle,
    provenance: id => store.read("source:" + id),
    publishHarness(harness, source) {
      text(source);
      return store.atomic(() => internHarness(harness, source));
    },
    publish(value, source) {
      text(source);
      const id = compositionId(value);
      return store.atomic(() => {
        const key = "release:" + id;
        const existing = readOne(key);
        // Verify existing references before interning, so a republish cannot
        // silently restore a missing dependency. Embedded v1 rows stay intact.
        if (existing !== undefined) resolve(id, existing);
        const bindings = Object.fromEntries(Object.entries(value.bindings).map(
          ([slot, harness]) => [slot, internHarness(harness, source)],
        ));
        if (existing === undefined) {
          store.append(key, canonical({ schema: manifestSchema, value: { ...value, bindings } }));
        }
        recordSource(id, source);
        return id;
      });
    },
    start(key, target) {
      text(key);
      const request = digest(target);
      return store.atomic(() => {
        const [prior] = store.read("request:" + key);
        if (prior) {
          const saved = JSON.parse(prior);
          if (saved.request !== request) throw new Error("Request key already used for a different target.");
          return resume(saved.process);
        }
        let resolved;
        if ("label" in target) {
          text(target.label);
          if ("composition" in target || "assignment" in target) throw new Error("Ambiguous release target.");
          const selected = lifecycle.label(target.label);
          if (!selected) throw new Error("Unknown label.");
          resolved = { ...selected, label: target.label };
        } else {
          text(target.composition);
          if (target.assignment !== undefined) text(target.assignment);
          resolved = { composition: target.composition, ...(target.assignment && { assignment: target.assignment }) };
        }
        load(resolved.composition);
        const process = crypto.randomUUID();
        const selection = { process, ...resolved };
        const pin = { ...selection, snapshot: digest(selection) };
        store.append("pin:" + process, canonical(pin));
        store.append("request:" + key, canonical({ request, process }));
        return Object.freeze(pin);
      });
    },
  };
}

export function memoryRegistry(): Registry {
  let records = new Map<string, string[]>();
  return registry({
    atomic(run) {
      const before = new Map(records);
      try { return run(); } catch (error) { records = before; throw error; }
    },
    read: key => [...records.get(key) ?? []],
    append(key, value) { records.set(key, [...records.get(key) ?? [], value]); },
  });
}
