import { arr, compile, int, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";

const id = int({ minimum: 1 });
const title = str({ minLength: 1, maxLength: 500 });
const kind = oneOf(["intent", "outcome", "ready"]);
const criteria = arr(str({ minLength: 1, maxLength: 1000 }), { maxItems: 20 });
const spec = obj({ title, kind: opt(kind), criteria: opt(criteria) });
const item = obj({
  id, title, kind, criteria, parentId: opt(id),
  status: oneOf(["active", "refined", "retired", "reviewed"]), delivery: opt(str({ minLength: 1 })),
});
export type Item = Static<typeof item>;
export type Backlog = Item[];

const valid = compile(arr(item)).check;
export function validate(items: unknown): asserts items is Backlog {
  if (!valid(items)) throw new Error("Invalid backlog data.");
  const parents = new Map(items.map(i => [i.id, i]));
  if (parents.size !== items.length) throw new Error("Duplicate backlog ID.");
  for (const i of items) {
    if ((i.status === "reviewed") !== !!i.delivery) throw new Error("Invalid delivery reference.");
    if (!i.title.trim() || i.criteria.some(c => !c.trim())) throw new Error("Blank backlog text.");
    if (i.kind === "ready" && !i.criteria.length) throw new Error("Ready items need acceptance criteria.");
    if (i.parentId && (i.parentId >= i.id || parents.get(i.parentId)?.status !== "refined")) {
      throw new Error("Invalid refinement lineage.");
    }
  }
}

export function active(items: Backlog) {
  return items.filter(i => i.status === "active");
}

export function inspect(items: Backlog) {
  const ordered = active(items);
  const gaps = ordered.flatMap(({ id, kind }, index) => {
    const target = index < 3 ? "ready" : index < 7 ? "outcome" : "intent";
    return kind === target ? [] : [{ id, position: index + 1, kind, target }];
  });
  return { count: ordered.length, ready: ordered.filter(i => i.kind === "ready").length, gaps };
}

// One set of closed argument schemas and operations for the CLI and the sandbox.
function command<S extends object>(name: string, description: string, inputSchema: S,
  run: (args: Static<S>) => unknown) {
  const valid = compile(inputSchema).check;
  return {
    name, description, inputSchema,
    execute(args: unknown) {
      if (!valid(args)) throw new Error(`Invalid arguments for ${name}.`);
      return run(args);
    },
  };
}

export function commands(items: Backlog) {
  const find = (id: number) => {
    const entry = items.find(i => i.id === id);
    if (!entry) throw new Error(`Unknown item ${id}.`);
    return entry;
  };
  const current = (id: number) => {
    const entry = find(id);
    if (entry.status !== "active") throw new Error(`Item ${id} is archived.`);
    return entry;
  };
  function make(data: Static<typeof spec>, id: number, parentId?: number): Item {
    return {
      id, title: data.title.trim(), kind: data.kind ?? "intent", criteria: data.criteria ?? [],
      status: "active", ...(parentId ? { parentId } : {}),
    };
  }

  return [
    command("list", "All active items in priority order. Each has id, title, kind, criteria and optional parentId.",
      obj({}), () => active(items)),
    command("inspect", "Counts and differences from the target granularity at each position.",
      obj({}), () => inspect(items)),
    command("ready", "Active ready items in priority order.", obj({}),
      () => active(items).filter(i => i.kind === "ready")),
    command("get", "Return item and ancestors, including archived parents.", obj({ id }), ({ id }) => {
      const entry = find(id);
      const ancestors: Item[] = [];
      let cursor = entry;
      while (cursor.parentId) {
        cursor = find(cursor.parentId);
        ancestors.push(cursor);
      }
      return { item: entry, ancestors };
    }),
    command("create", "Append a new item. Defaults to intent.", spec, args => {
      const entry = make(args, items.length + 1);
      items.push(entry);
      return entry;
    }),
    command("revise", "Change only the supplied fields. Ready items require criteria.",
      obj({ id, title: opt(title), kind: opt(kind), criteria: opt(criteria) }), ({ id, ...patch }) =>
        Object.assign(current(id), patch)),
    command("refine", "Replace a parent in place with ordered children. Preserve all remaining scope.",
      obj({ id, children: arr(spec, { minItems: 2, maxItems: 12 }) }), ({ id, children }) => {
        const parent = current(id);
        const added = children.map((c, index) => make(c, items.length + index + 1, id));
        parent.status = "refined";
        items.splice(items.indexOf(parent), 0, ...added);
        return added;
      }),
    command("reorder", "Move one active item to a 1-based position.", obj({ id, position: id }),
      ({ id, position }) => {
        const entry = current(id);
        if (position > active(items).length) throw new Error("Position outside backlog.");
        items.splice(items.indexOf(entry), 1);
        const before = active(items)[position - 1];
        items.splice(before ? items.indexOf(before) : items.length, 0, entry);
        return active(items);
      }),
    command("retire", "Archive an obsolete item without erasing its history.", obj({ id }), ({ id }) => {
      const entry = current(id);
      entry.status = "retired";
      return entry;
    }),
  ];
}
