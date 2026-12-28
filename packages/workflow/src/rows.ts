import { canonical, parseCanonical, type Row } from "@mayotray/host";
import { blueprint, instance, metadata, type Metadata } from "./protocol.js";
import type { Blueprint, Instance, Snapshot } from "./types.js";

export function toRows({ blueprint, instances, ...meta }: Snapshot): Row[] {
  return [
    { relation: "blueprint", key: "[]", body: canonical(blueprint) },
    ...instances.map(item => ({ relation: "instance", key: canonical([item.id]), body: canonical(item) })),
    { relation: "meta", key: "[]", body: canonical(meta) },
  ];
}

export function fromRows(rows: readonly Row[]): Snapshot {
  let meta: Metadata | undefined;
  let definition: Blueprint | undefined;
  const instances: Instance[] = [];
  const keys = new Set<string>();
  for (const { relation, key, body } of rows) {
    const value = parseCanonical(body);
    if (relation === "meta" && key === "[]" && !meta && metadata(value)) meta = value;
    else if (relation === "blueprint" && key === "[]" && !definition && blueprint(value)) definition = value;
    else if (relation === "instance" && instance(value) && key === canonical([value.id]) && !keys.has(key)) {
      keys.add(key);
      instances.push(value);
    } else throw new TypeError("Invalid or duplicate workflow row");
  }
  if (!meta || !definition) throw new TypeError("Missing workflow metadata or blueprint");
  instances.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { ...meta, blueprint: definition, instances };
}
