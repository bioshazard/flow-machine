import { createHash } from "node:crypto";

// One unambiguous representation of plain JSON. Never silently omit values
// like functions or undefined from a behavior-bearing configuration.
export function canonical(value: unknown): string {
  const active = new Set<object>();
  function encode(v: unknown): string {
    if (v === null || typeof v === "string" || typeof v === "boolean" || Number.isFinite(v)) {
      return JSON.stringify(v);
    }
    if (typeof v !== "object" || active.has(v)) throw new Error("Expected acyclic JSON data.");
    active.add(v);
    const keys = Object.keys(v);
    if (Reflect.ownKeys(v).length !== keys.length + Number(Array.isArray(v)) ||
        keys.some(k => !Object.hasOwn(Object.getOwnPropertyDescriptor(v, k)!, "value"))) {
      throw new Error("Expected plain JSON data properties.");
    }
    let result: string;
    if (Array.isArray(v)) {
      if (keys.length !== v.length || keys.some((k, i) => k !== String(i))) throw new Error("Expected a dense JSON array.");
      result = "[" + v.map(encode).join(",") + "]";
    } else {
      const proto = Object.getPrototypeOf(v);
      if (proto !== null && proto !== Object.prototype) throw new Error("Expected a plain JSON object.");
      result = "{" + keys.sort().map(k => JSON.stringify(k) + ":" + encode((v as Record<string, unknown>)[k])).join(",") + "}";
    }
    active.delete(v);
    return result;
  }
  return encode(value);
}

export function digest(value: unknown): string {
  return "sha256:" + createHash("sha256").update(canonical(value)).digest("hex");
}
