import { canonical, parseCanonical, type Row } from "@mayotray/host";
import { job, metadata, resource } from "./protocol.js";
import type { Job, Resource, Snapshot } from "./types.js";

function record(relation: string, key: string[], value: unknown): Row {
  return { relation, key: canonical(key), body: canonical(value) };
}

export function toRows({ jobs, resources, ...meta }: Snapshot): Row[] {
  return [
    ...jobs.map(item => record("job", [item.id], item)),
    record("meta", [], meta),
    ...resources.map(item => record("resource", [item.id], item)),
  ];
}

export function fromRows(rows: readonly Row[]): Snapshot {
  let meta: Omit<Snapshot, "jobs" | "resources"> | undefined;
  const jobs: Job[] = [], resources: Resource[] = [];
  const seen = new Set<string>();
  for (const { relation, key, body } of rows) {
    const rowId = canonical([relation, key]);
    if (seen.has(rowId)) throw new TypeError("Duplicate schedule row");
    seen.add(rowId);
    const value = parseCanonical(body);
    if (relation === "meta" && key === "[]" && metadata(value)) meta = value;
    else if (relation === "job" && job(value) && key === canonical([value.id])) jobs.push(value);
    else if (relation === "resource" && resource(value) && key === canonical([value.id])) resources.push(value);
    else throw new TypeError("Invalid schedule row");
  }
  if (!meta) throw new TypeError("Missing schedule metadata");
  const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return { ...meta, jobs: jobs.sort(byId), resources: resources.sort(byId) };
}
