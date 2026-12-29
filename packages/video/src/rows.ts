import { canonical, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { asset, clip, marker, metadata } from "./protocol.js";
import type { Asset, Clip, Marker, Snapshot } from "./types.js";

export function toRows({ assets, clips, markers, ...meta }: Snapshot): Row[] {
  const row = (relation: string, key: string[], body: unknown): Row => ({ relation, key: canonical(key), body: canonical(body) });
  return [
    ...assets.map(value => row("asset", [value.digest], value)),
    ...clips.map(value => row("clip", [value.id], value)),
    ...markers.map(value => row("marker", [value.id], value)),
    row("meta", [], meta),
  ];
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Pick<Snapshot, "engine" | "schema" | "tx" | "ctx"> | undefined;
  const assets: Asset[] = [], clips: Clip[] = [], markers: Marker[] = [];
  const seen = new Set<string>();
  for (const { relation, key, body } of rows) {
    const rowId = canonical([relation, key]);
    if (seen.has(rowId)) throw new TypeError("Duplicate video row");
    seen.add(rowId);
    const value = parseCanonical(body);
    if (relation === "meta" && key === "[]" && metadata(value)) meta = value;
    else if (relation === "asset" && asset(value) && key === canonical([value.digest])) assets.push(value);
    else if (relation === "clip" && clip(value) && key === canonical([value.id])) clips.push(value);
    else if (relation === "marker" && marker(value) && key === canonical([value.id])) markers.push(value);
    else throw new TypeError("Invalid video row");
  }
  if (!meta) throw new TypeError("Missing video metadata");
  const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return {
    ...meta, assets: assets.sort((a, b) => a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : 0),
    clips: clips.sort(byId), markers: markers.sort(byId),
  };
}
