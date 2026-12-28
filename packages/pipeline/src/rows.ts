import { canonical, encodeSortableKey, HostError, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { fields, metadata, runRow, snapshot } from "./protocol.js";
import type { Snapshot } from "./types.js";

const keyFor = (id: string, index?: number) => encodeSortableKey(index === undefined
  ? [{ kind: "str", value: id }]
  : [{ kind: "str", value: id }, { kind: "int", value: String(index) }]);
const row = (relation: string, key: string, body: unknown): Row => ({ relation, key, body: canonical(body) });
const lists = ["results", "steps", "trace"] as const;

export function toRows({ definition, runs, ...header }: Snapshot): Row[] {
  const rows = [
    row("meta", "[]", { ...header, runIds: runs.map(run => run.id) }),
    row("definition", "[]", definition),
  ];
  for (const run of runs) {
    rows.push(row("run", keyFor(run.id), {
      ...run, results: run.results.length, steps: run.steps.length, trace: run.trace.length,
    }));
    for (const name of lists) {
      run[name].forEach((item, index) => rows.push(row(name, keyFor(run.id, index), item)));
    }
  }
  return rows;
}

function stored(condition: unknown): asserts condition {
  if (!condition) throw new HostError("CorruptHistory");
}

export function fromRows(rows: Row[]): Snapshot {
  const bodies = new Map<string, unknown>();
  for (const item of rows) {
    stored(fields(item, "relation", "key", "body") && typeof item.relation === "string" && typeof item.key === "string");
    const identity = canonical([item.relation, item.key]);
    stored(!bodies.has(identity));
    try {
      bodies.set(identity, parseCanonical(item.body));
    } catch {
      throw new HostError("CorruptHistory");
    }
  }
  function take(relation: string, key: string) {
    const identity = canonical([relation, key]);
    const value = bodies.get(identity);
    stored(bodies.delete(identity));
    return value;
  }
  const meta = take("meta", "[]");
  stored(metadata(meta));
  const { runIds, ...header } = meta;
  const definition = take("definition", "[]");
  const runs = runIds.map(id => {
    const run = take("run", keyFor(id));
    stored(runRow(run) && run.id === id);
    function read(name: typeof lists[number], length: number) {
      stored(length <= bodies.size);
      return Array.from({ length }, (_, index) => take(name, keyFor(id, index)));
    }
    return { ...run, steps: read("steps", run.steps), results: read("results", run.results), trace: read("trace", run.trace) };
  });
  const state = { ...header, definition, runs };
  stored(bodies.size === 0 && snapshot(state));
  return state;
}
