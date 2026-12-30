import { canonical, compareRows, HostError, parseCanonical, type Patch, type Row } from "@mayotray/host";
import { list, meta, section, snapshot, todo } from "./protocol.js";
import type { List, Mutation, Section, Snapshot, Todo } from "./types.js";

function header({ engine, schema, tx }: Snapshot) {
  return canonical({ engine, schema, tx });
}

export function toRows(state: Snapshot): Row[] {
  const rows = [{ relation: "meta", key: "[]", body: header(state) }];
  for (const relation of ["list", "section", "todo"] as const) {
    for (const row of state[`${relation}s`]) rows.push({ relation, key: canonical(row.id), body: canonical(row) });
  }
  return rows;
}

export function fromRows(rows: Row[]): Snapshot {
  let info: Pick<Snapshot, "engine" | "schema" | "tx"> | undefined;
  const lists: List[] = [], sections: Section[] = [], todos: Todo[] = [];
  try {
    for (const { relation, key, body } of [...rows].sort(compareRows)) {
      const value = parseCanonical(body);
      if (relation === "meta" && !info && key === "[]" && meta(value)) info = value;
      else if (relation === "list" && list(value) && key === canonical(value.id)) lists.push(value);
      else if (relation === "section" && section(value) && key === canonical(value.id)) sections.push(value);
      else if (relation === "todo" && todo(value) && key === canonical(value.id)) todos.push(value);
      else throw new HostError("CorruptHistory");
    }
  } catch (cause) {
    throw new HostError("CorruptHistory", {}, { cause });
  }
  const state = { ...info, lists, sections, todos };
  if (!snapshot(state)) throw new HostError("CorruptHistory");
  return state;
}

function lookup(rows: readonly { id: string }[], id: string) {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const row = rows[mid]!;
    if (row.id === id) return canonical(row);
    if (row.id < id) lo = mid + 1;
    else hi = mid;
  }
  return null;
}

export function projectPatch({ before, state, diff }: Mutation & { before: Snapshot }): Patch[] {
  const patch: Patch[] = [{ relation: "meta", key: "[]", before: header(before), after: header(state) }];
  for (const { element: { named: { key } } } of diff.changedInputs) {
    const [relation, id] = key.split("/");
    if ((relation !== "todo" && relation !== "list" && relation !== "section") || !id) throw new HostError("EngineProtocol");
    const old = lookup(before[`${relation}s`], id);
    const next = lookup(state[`${relation}s`], id);
    if (old !== next) patch.push({ relation, key: canonical(id), before: old, after: next });
  }
  return patch.sort(compareRows);
}
