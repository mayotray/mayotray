import { canonical } from "@mayotray/host";
import { assemble, bounded, defaultProfile, duration, exact, frameTicks, header, prepare, readHeader,
  requireJsonDepth, requireValue, ticks, VideoInterchangeError } from "./interchange.js";
import { asset, fields, marker, rate } from "./protocol.js";
import { TICKS_PER_SECOND } from "./types.js";
import type { Asset, Clip, Marker, Profile, Rate, Snapshot } from "./types.js";

export { VideoInterchangeError, type VideoInterchangeErrorCode } from "./interchange.js";

function time(at: number, fps: Rate) {
  const numerator = BigInt(at) * BigInt(fps.num);
  const denominator = ticks * BigInt(fps.den);
  const aligned = numerator % denominator === 0n;
  return {
    OTIO_SCHEMA: "RationalTime.1",
    rate: aligned ? fps.num / fps.den : TICKS_PER_SECOND,
    value: aligned ? exact(numerator, denominator) : at,
  };
}

function range(start: number, length: number, fps: Rate) {
  return { OTIO_SCHEMA: "TimeRange.1", start_time: time(start, fps), duration: time(length, fps) };
}

function effects({ num, den }: Rate) {
  return num === den ? [] : [{
    OTIO_SCHEMA: "LinearTimeWarp.1", name: "", effect_name: "LinearTimeWarp", time_scalar: num / den, metadata: {},
  }];
}

export function exportOtio(state: Snapshot, profile: Profile = defaultProfile): string {
  const { assets, cuts, timeline, attached, detached } = prepare(state);
  const info = header(state, profile);
  const { fps } = info;
  const markers = (rows: Marker[]) => rows.map(({ id, at, label }) => ({
    OTIO_SCHEMA: "Marker.2", name: label, color: "RED", marked_range: range(at, 0, fps),
    metadata: { mayotray: { id } },
  }));
  const unused = new Set(assets.values());
  const tracks = [];
  let children: unknown[] = [];
  let cursor = 0;
  let previous: Clip | undefined;
  for (const c of cuts) {
    if (c.track !== previous?.track || c.lane !== previous.lane) {
      children = [];
      cursor = 0;
      tracks.push({
        OTIO_SCHEMA: "Track.1", kind: c.track === "audio" ? "Audio" : "Video", name: `${c.track}.${c.lane}`,
        enabled: c.track !== "caption", metadata: { mayotray: { track: c.track, lane: c.lane } }, children,
      });
    }
    if (cursor < c.start) children.push({ OTIO_SCHEMA: "Gap.1", source_range: range(0, c.start - cursor, fps) });
    const a = assets.get(c.digest)!;
    unused.delete(a);
    const span = duration(c);
    children.push({
      OTIO_SCHEMA: "Clip.1", name: c.id, source_range: range(c.sourceIn, span, fps),
      effects: effects(c.rate), markers: markers(attached.get(c.id) ?? []),
      metadata: { mayotray: { rate: c.rate, curves: c.curves, offset: c.offset } },
      media_reference: {
        OTIO_SCHEMA: "ExternalReference.1", target_url: a.digest, available_range: range(0, a.duration, fps),
        metadata: { mayotray: { digest: a.digest, geometry: a.geometry } },
      },
    });
    cursor = c.start + span;
    previous = c;
  }
  return bounded(JSON.stringify({
    OTIO_SCHEMA: "Timeline.1", name: "mayotray.video", global_start_time: time(0, fps),
    metadata: { mayotray: { header: info, unused: [...unused], detached } },
    tracks: { OTIO_SCHEMA: "Stack.1", name: "tracks", markers: markers(timeline), children: tracks },
  }));
}

function object(value: unknown, schema: string, ...keys: string[]) {
  requireValue(fields(value, "OTIO_SCHEMA", ...keys) && value.OTIO_SCHEMA === schema, schema);
  return value;
}

function metadata(value: unknown, ...keys: string[]) {
  requireValue(fields(value, "mayotray") && fields(value.mayotray, ...keys), "OTIO metadata");
  return value.mayotray;
}

function readTime(value: unknown, fps: Rate) {
  const t = object(value, "RationalTime.1", "value", "rate");
  requireValue(typeof t.value === "number" && Number.isSafeInteger(t.value) && t.value >= 0, "OTIO time");
  if (t.rate === TICKS_PER_SECOND) return t.value;
  requireValue(t.rate === fps.num / fps.den, "OTIO rate");
  return frameTicks(t.value, fps);
}

function readRange(value: unknown, fps: Rate) {
  const r = object(value, "TimeRange.1", "start_time", "duration");
  return { start: readTime(r.start_time, fps), span: readTime(r.duration, fps) };
}

function readMarkers(value: unknown, fps: Rate, digest = ""): Marker[] {
  requireValue(Array.isArray(value) && value.length <= 1024, "OTIO markers");
  return value.map(item => {
    const m = object(item, "Marker.2", "name", "color", "marked_range", "metadata");
    const { start, span } = readRange(m.marked_range, fps);
    const { id } = metadata(m.metadata, "id");
    requireValue(!span && m.color === "RED" && typeof id === "string" && typeof m.name === "string", "point marker");
    return { id, label: m.name, digest, at: start, lock: digest ? "source" : "timeline" };
  });
}

function readReference(value: unknown, fps: Rate): Asset {
  const ref = object(value, "ExternalReference.1", "target_url", "available_range", "metadata");
  const { digest, geometry } = metadata(ref.metadata, "digest", "geometry");
  const { start, span } = readRange(ref.available_range, fps);
  const result = { digest, geometry, duration: span };
  requireValue(start === 0 && ref.target_url === digest && asset(result), "OTIO reference");
  return result;
}

function readJson(text: string): unknown {
  text = bounded(text, "InvalidJson");
  requireJsonDepth(text, "OTIO nesting");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new VideoInterchangeError("InvalidJson", "malformed OTIO JSON");
  }
  const stack: Set<string>[] = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    const part = token[0];
    if (part === "{" || part === "[") stack.push(new Set());
    else if (part === "}" || part === "]") stack.pop();
    else if (part.endsWith(":")) {
      const key = JSON.parse(part.slice(0, -1));
      const keys = stack.at(-1)!;
      requireValue(!keys.has(key), "duplicate JSON field", "InvalidJson");
      keys.add(key);
    } else if (!part.startsWith('"')) {
      requireValue(String(Number(part)) === part.replace(/\.0+$/, ""), "imprecise JSON number", "InvalidJson");
    }
  }
  return value;
}

export function importOtio(text: string): Snapshot {
  const root = object(readJson(text), "Timeline.1", "name", "global_start_time", "metadata", "tracks");
  const meta = metadata(root.metadata, "header", "unused", "detached");
  const info = readHeader(meta.header);
  const { fps } = info;
  requireValue(root.name === "mayotray.video" && readTime(root.global_start_time, fps) === 0 &&
    Array.isArray(meta.unused) && meta.unused.every(asset) &&
    Array.isArray(meta.detached) && meta.detached.every(m => marker(m) && m.lock === "source"), "OTIO timeline");
  const stack = object(root.tracks, "Stack.1", "name", "markers", "children");
  requireValue(stack.name === "tracks" && Array.isArray(stack.children) && stack.children.length <= 768, "OTIO stack");
  const markers = readMarkers(stack.markers, fps);
  const assets = new Map<string, Asset>();
  const clips: Clip[] = [];
  const lanes = new Set<string>();
  for (const child of stack.children) {
    const node = object(child, "Track.1", "kind", "name", "enabled", "metadata", "children");
    const { track, lane } = metadata(node.metadata, "track", "lane");
    requireValue((track === "video" || track === "audio" || track === "caption") && typeof lane === "number" &&
      node.kind === (track === "audio" ? "Audio" : "Video") && node.enabled === (track !== "caption") &&
      node.name === `${track}.${lane}` && !lanes.has(node.name) && Array.isArray(node.children) &&
      node.children.length > 0 && node.children.length <= 2048, "OTIO lane");
    lanes.add(node.name);
    let start = 0;
    let gap = false;
    for (const item of node.children) {
      if (item?.OTIO_SCHEMA === "Gap.1") {
        const g = object(item, "Gap.1", "source_range");
        const r = readRange(g.source_range, fps);
        requireValue(!gap && !r.start && r.span > 0, "OTIO gap");
        start += r.span;
        gap = true;
        continue;
      }
      gap = false;
      const c = object(item, "Clip.1", "name", "source_range", "effects", "markers", "metadata", "media_reference");
      const a = readReference(c.media_reference, fps);
      const prior = assets.get(a.digest);
      requireValue(!prior || canonical(prior) === canonical(a), "conflicting media references");
      assets.set(a.digest, a);
      const { start: sourceIn, span } = readRange(c.source_range, fps);
      const data = metadata(c.metadata, "rate", "curves", "offset");
      requireValue(typeof c.name === "string" && rate(data.rate) && typeof data.offset === "number" &&
        Array.isArray(data.curves) && Array.isArray(c.effects) && c.effects.length === (data.rate.num === data.rate.den ? 0 : 1),
      "OTIO clip");
      if (c.effects.length) {
        const e = object(c.effects[0], "LinearTimeWarp.1", "effect_name", "name", "metadata", "time_scalar");
        requireValue(e.name === "" && e.effect_name === "LinearTimeWarp" && fields(e.metadata) &&
          e.time_scalar === data.rate.num / data.rate.den, "OTIO speed");
      }
      const sourceOut = sourceIn + exact(BigInt(span) * BigInt(data.rate.num), BigInt(data.rate.den));
      const attached = readMarkers(c.markers, fps, a.digest);
      requireValue(attached.every(m => m.at >= sourceIn && m.at < sourceOut), "OTIO marker placement");
      markers.push(...attached);
      clips.push({ id: c.name, digest: a.digest, track, lane, start, sourceIn, sourceOut,
        rate: data.rate, curves: data.curves, offset: data.offset });
      start += span;
    }
    requireValue(!gap, "trailing gap");
  }
  return assemble(info, [...assets.values(), ...meta.unused], clips, markers.concat(meta.detached));
}
