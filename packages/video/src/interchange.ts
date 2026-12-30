import { canonical, HostError, parseCanonical } from "@mayotray/host";
import { fields, metadata, profile as validProfile, rate, snapshot } from "./protocol.js";
import { ENGINE, SCHEMA, TICKS_PER_SECOND } from "./types.js";
import type { Asset, Clip, Marker, Profile, Rate, Snapshot } from "./types.js";

export const defaultProfile: Profile = { fps: { num: 24, den: 1 }, sampleRate: 48000, rounding: "nearest" };
export const ticks = BigInt(TICKS_PER_SECOND);
const encoder = new TextEncoder();
const limit = 8 * 1024 * 1024;
const maxJsonDepth = 32;

export type VideoInterchangeErrorCode = "InvalidDocument" | "InvalidJson" | "InvalidXml" | "LimitExceeded";

export class VideoInterchangeError extends HostError {
  declare readonly code: VideoInterchangeErrorCode;

  constructor(code: VideoInterchangeErrorCode, reason?: string) {
    super(code, reason === undefined ? {} : { reason });
    this.name = "VideoInterchangeError";
    if (reason !== undefined) this.message = `Invalid or unsupported video interchange: ${reason}`;
  }
}

export function requireValue(condition: unknown, reason: string, code: VideoInterchangeErrorCode = "InvalidDocument"): asserts condition {
  if (!condition) throw new VideoInterchangeError(code, reason);
}

export function bounded(text: string, code: VideoInterchangeErrorCode = "InvalidDocument"): string {
  requireValue(typeof text === "string", "expected UTF-8 text", code);
  requireValue(text.length <= limit, "expected up to 8 MiB of UTF-8", "LimitExceeded");
  requireValue(text.isWellFormed(), "expected well-formed UTF-8 text", code);
  requireValue(encoder.encode(text).length <= limit, "expected up to 8 MiB of UTF-8", "LimitExceeded");
  return text;
}

export function requireJsonDepth(text: string, reason: string) {
  let depth = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{" || c === "[") {
      if (++depth > maxJsonDepth) throw new VideoInterchangeError("LimitExceeded", `${reason} exceeds ${maxJsonDepth}`);
    } else if ((c === "}" || c === "]") && depth > 0) depth--;
  }
}

export function readCanonical(text: string, field: string): unknown {
  requireJsonDepth(text, `${field} JSON nesting`);
  try {
    return parseCanonical(text);
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
    throw new VideoInterchangeError("InvalidJson", `${field}: expected canonical JSON`);
  }
}

export function exact(n: bigint, d: bigint): number {
  requireValue(d > 0n && n >= 0n && n % d === 0n && n / d <= BigInt(Number.MAX_SAFE_INTEGER), "inexact or unsafe time");
  return Number(n / d);
}

export function frameTicks(frames: number, fps: Rate): number {
  return exact(BigInt(frames) * ticks * BigInt(fps.den), BigInt(fps.num));
}

export function duration(c: Clip): number {
  return exact(BigInt(c.sourceOut - c.sourceIn) * BigInt(c.rate.den), BigInt(c.rate.num));
}

export function header(state: Snapshot, profile: Profile) {
  requireValue(validProfile(profile), "render profile");
  return { ctx: state.ctx, tx: state.tx, fps: profile.fps };
}

export function readHeader(value: unknown) {
  requireValue(fields(value, "ctx", "tx", "fps") && rate(value.fps), "timeline metadata");
  const meta = { engine: ENGINE, schema: SCHEMA, ctx: value.ctx, tx: value.tx };
  requireValue(metadata(meta), "snapshot metadata");
  return { ctx: meta.ctx, tx: meta.tx, fps: value.fps };
}

const tracks = { video: 0, audio: 1, caption: 2 };

export function prepare(state: Snapshot) {
  let valid = false;
  try {
    valid = snapshot(state) && encoder.encode(canonical(state)).length <= 1048576;
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
  }
  requireValue(valid, "snapshot");
  const assets = new Map(state.assets.map(a => [a.digest, a]));
  const cuts = [...state.clips].sort((a, b) => tracks[a.track] - tracks[b.track] || a.lane - b.lane || a.start - b.start);
  let last: Clip | undefined;
  let length = 0;
  for (const c of cuts) {
    const span = duration(c);
    requireValue(c.sourceOut <= (assets.get(c.digest)?.duration ?? 0), "source bounds");
    requireValue(Number.isSafeInteger(c.start + span) && Number.isSafeInteger(c.offset + span) &&
      (c.curves.length || !c.offset), "clip bounds");
    requireValue(!last || last.track !== c.track || last.lane !== c.lane || c.start >= last.start + duration(last), "overlap");
    length = Math.max(length, c.start + span);
    last = c;
  }
  const timeline: Marker[] = [], detached: Marker[] = [];
  const attached = new Map<string, Marker[]>();
  for (const marker of state.markers) {
    if (marker.lock === "timeline") {
      timeline.push(marker);
      continue;
    }
    requireValue(marker.at < (assets.get(marker.digest)?.duration ?? 0), "marker bounds");
    const clip = cuts.find(c => c.digest === marker.digest && c.sourceIn <= marker.at && marker.at < c.sourceOut);
    if (!clip) detached.push(marker);
    else {
      const markers = attached.get(clip.id) ?? [];
      markers.push(marker);
      attached.set(clip.id, markers);
    }
  }
  return { assets, cuts, length, timeline, attached, detached };
}

export function assemble({ ctx, tx }: ReturnType<typeof header>, assets: Asset[], clips: Clip[], markers: Marker[]): Snapshot {
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const state: Snapshot = {
    engine: ENGINE, schema: SCHEMA, ctx, tx,
    assets: assets.sort((a, b) => compare(a.digest, b.digest)),
    clips: clips.sort((a, b) => compare(a.id, b.id)),
    markers: markers.sort((a, b) => compare(a.id, b.id)),
  };
  prepare(state);
  return state;
}
