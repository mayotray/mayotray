import { canonical, EngineError, isPortableTzVersion } from "@mayotray/host";
import { ENGINE, SCHEMA, TICKS_PER_SECOND } from "./types.js";
import type {
  AffectedRange, Asset, Boundary, Change, Clip, Curve, Edit, Fraction, Geometry, Keyframe, Marker, MutationDiff,
  Plan, Position, Profile, Rate, Segment, Snapshot, Tx, VideoContext,
} from "./types.js";

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

export function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

type Guard<T> = (value: unknown) => value is T;

function shape<T>(guards: { [K in keyof T]: Guard<T[K]> }): Guard<T> {
  const keys = Object.keys(guards) as (keyof T & string)[];
  return (value): value is T => fields(value, ...keys) && keys.every(key => guards[key](value[key]));
}

function oneOf<const T extends string | number>(...choices: T[]): Guard<T> {
  return (value): value is T => choices.some(choice => choice === value);
}

function list<T>(item: Guard<T>, max: number): Guard<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.length <= max && value.every(item);
}

function ordered<T>(rows: readonly T[], key: (row: T) => string | number): boolean {
  return rows.every((row, i) => i === 0 || key(rows[i - 1]!) < key(row));
}

const text = (value: unknown): value is string => typeof value === "string";
const bool = (value: unknown): value is boolean => typeof value === "boolean";
const id = (value: unknown): value is string => text(value) && /^[A-Za-z0-9_.-]{1,96}$/.test(value);
const digest = (value: unknown): value is string => text(value) && /^sha256:[0-9a-f]{64}$/.test(value);
const integer = (min: number, max = Number.MAX_SAFE_INTEGER): Guard<number> =>
  (value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const tick = integer(0);
const ratePart = integer(1, 1_000_000);

function decimal(min: bigint, max: bigint): Guard<string> {
  return (value): value is string => {
    if (!text(value) || !/^(0|-?[1-9]\d{0,19})$/.test(value)) return false;
    const n = BigInt(value);
    return n >= min && n <= max;
  };
}

export const tx: Guard<Tx> = decimal(0n, 0xffffffffffffffffn);
const context = shape<VideoContext>({
  clockMs: decimal(-0x8000000000000000n, 0x7fffffffffffffffn), seed: decimal(0n, 0x7fffffffffffffffn),
  timeZone: oneOf("UTC"), tzVersion: isPortableTzVersion,
});

function reduced(a: bigint, b: bigint): boolean {
  while (b) [a, b] = [b, a % b];
  return a === 1n;
}

export function rate(value: unknown): value is Rate {
  return fields(value, "num", "den") && ratePart(value.num) && ratePart(value.den) &&
    reduced(BigInt(value.num), BigInt(value.den));
}

const geometry = shape<Geometry>({
  width: integer(1, 65535), height: integer(1, 65535), sar: rate, rotation: oneOf(0, 90, 180, 270),
  mirrorX: bool, mirrorY: bool,
});
export const asset = shape<Asset>({ digest, duration: integer(1), geometry });
const keyframe = shape<Keyframe>({
  at: tick, value: integer(-1_000_000, 16_000_000), interpolation: oneOf("step", "linear", "easeIn", "easeOut", "easeInOut"),
});
const curve = shape<Curve>({ property: oneOf("gain", "opacity", "x", "y"), points: list(keyframe, 8192) });
const clipFields = shape<Clip>({
  id, digest, sourceIn: tick, sourceOut: tick, start: tick, rate, track: oneOf("video", "audio", "caption"),
  lane: integer(0, 255), curves: list(curve, 4), offset: tick,
});
const ranges = {
  gain: integer(0, 16_000_000), opacity: integer(0, 1_000_000),
  x: integer(-1_000_000, 1_000_000), y: integer(-1_000_000, 1_000_000),
};

export function curveSample(value: unknown, property: Curve["property"]): value is { value: number } {
  return fields(value, "value") && Object.hasOwn(ranges, property) && ranges[property](value.value);
}

export function clip(value: unknown): value is Clip {
  return clipFields(value) && value.sourceIn < value.sourceOut && ordered(value.curves, c => c.property) &&
    value.curves.every(({ property, points }) => (property === "gain") === (value.track === "audio") &&
      points.length > 0 && ordered(points, p => p.at) && points.every(p => ranges[property](p.value)));
}

const encoder = new TextEncoder();
export function marker(value: unknown): value is Marker {
  return fields(value, "id", "lock", "digest", "at", "label") && id(value.id) && tick(value.at) &&
    text(value.label) && encoder.encode(value.label).length <= 512 &&
    ((value.lock === "timeline" && value.digest === "") || (value.lock === "source" && digest(value.digest)));
}

const meta = { engine: oneOf(ENGINE), schema: oneOf(SCHEMA), tx, ctx: context };
export const metadata = shape<Pick<Snapshot, "engine" | "schema" | "tx" | "ctx">>(meta);
const snapshotFields = shape<Snapshot>({ ...meta, assets: list(asset, 1024), clips: list(clip, 1024), markers: list(marker, 1024) });

export function snapshot(value: unknown): value is Snapshot {
  if (!snapshotFields(value)) return false;
  let points = 0;
  for (const c of value.clips) for (const curve of c.curves) points += curve.points.length;
  return points <= 8192 && ordered(value.assets, a => a.digest) && ordered(value.clips, c => c.id) && ordered(value.markers, m => m.id);
}

function changes<T>(item: Guard<T>, key: (row: T) => string): Guard<Change<T>[]> {
  const change = (v: unknown): v is Change<T> => fields(v, "id", "before", "after") &&
    (v.before === null || (item(v.before) && key(v.before) === v.id)) &&
    (v.after === null || (item(v.after) && key(v.after) === v.id)) &&
    (v.before !== null || v.after !== null) &&
    (v.before === null || v.after === null || canonical(v.before) !== canonical(v.after));
  const rows = list(change, 2048);
  return (v): v is Change<T>[] => rows(v) && ordered(v, c => c.id);
}

const assetChanges = changes(asset, a => a.digest);
const clipChanges = changes(clip, c => c.id);
const markerChanges = changes(marker, m => m.id);

function selector(value: unknown, kind: string, id: string): boolean {
  return fields(value, "element") && fields(value.element, "named") && fields(value.element.named, "namespace", "key") &&
    value.element.named.namespace === `mayotray.video.${kind}` && value.element.named.key === id;
}

function segmentSelectors(value: unknown, assets: Change<Asset>[], clips: Change<Clip>[], state?: Snapshot): boolean {
  if (!Array.isArray(value) || value.length > 2048) return false;
  const changedGeometry = new Set(assets.filter(({ before, after }) =>
    before && after && canonical(before.geometry) !== canonical(after.geometry)).map(change => change.id));
  const required = new Set(clips.map(change => change.id));
  if (state && changedGeometry.size) {
    for (const clip of state.clips) if (changedGeometry.has(clip.digest)) required.add(clip.id);
  }
  let last = "";
  for (const item of value) {
    const key = item?.element?.named?.key;
    if (!id(key) || key <= last || !selector(item, "segment", key)) return false;
    if (!required.delete(key) && (state || !changedGeometry.size)) return false;
    last = key;
  }
  return required.size === 0;
}

export function mutationDiff(value: unknown, state?: Snapshot): value is MutationDiff {
  if (!fields(value, "v", "baseTx", "tx", "assets", "clips", "markers", "changedInputs", "recomputedDependents") ||
    value.v !== 1 || !tx(value.baseTx) || !tx(value.tx) || BigInt(value.tx) !== BigInt(value.baseTx) + 1n ||
    !assetChanges(value.assets) || !clipChanges(value.clips) || !markerChanges(value.markers)) return false;
  const { assets, clips, markers, changedInputs, recomputedDependents } = value;
  return Array.isArray(changedInputs) && changedInputs.length === assets.length + clips.length + markers.length &&
    segmentSelectors(recomputedDependents, assets, clips, state) &&
    assets.every(({ id }, i) => selector(changedInputs[i], "asset", id)) &&
    clips.every(({ id }, i) => selector(changedInputs[assets.length + i], "clip", id)) &&
    markers.every(({ id }, i) => selector(changedInputs[assets.length + clips.length + i], "marker", id));
}

export function inverse(value: unknown, diff: MutationDiff): value is Edit[] {
  const swap = ({ id, before, after }: Change<unknown>) => ({ id, before: after, after: before });
  return Array.isArray(value) && value.length === 1 && canonical(value[0]) === canonical({
    op: "restore", assets: diff.assets.map(swap), clips: diff.clips.map(swap), markers: diff.markers.map(swap),
  });
}

export function fraction(value: unknown): value is Fraction {
  return fields(value, "num", "den") && text(value.num) && text(value.den) &&
    /^(0|[1-9]\d{0,38})$/.test(value.num) && /^[1-9]\d{0,38}$/.test(value.den) && reduced(BigInt(value.num), BigInt(value.den));
}

const affectedRange = shape<AffectedRange>({ id, start: fraction, end: fraction });
const rangeList = list(affectedRange, 1024);
export function affectedRanges(value: unknown): value is AffectedRange[] {
  return rangeList(value) && ordered(value, r => r.id) && value.every(({ start, end }) =>
    BigInt(start.num) * BigInt(end.den) < BigInt(end.num) * BigInt(start.den));
}

export const profile = shape<Profile>({ fps: rate, sampleRate: ratePart, rounding: oneOf("nearest", "floor", "ceil") });
const position = shape<Position>({ exact: fraction, rounded: tick });
const boundary = shape<Boundary>({ tick, frame: position, sample: position });
const segment = shape<Segment>({ clip, geometry, start: boundary, end: boundary });
const planFields = shape<Plan>({
  v: oneOf(1), profile, ticksPerSecond: oneOf(TICKS_PER_SECOND), segments: list(segment, 1024),
});
const tracks = { video: 0, audio: 1, caption: 2 };

export function matchesDuration(clip: Clip, end: number): boolean {
  return BigInt(end - clip.start) * BigInt(clip.rate.num) ===
    BigInt(clip.sourceOut - clip.sourceIn) * BigInt(clip.rate.den);
}

export function plan(value: unknown): value is Plan {
  if (!planFields(value)) return false;
  const seen = new Set<string>();
  let prev: Clip | undefined;
  for (const { clip, start, end } of value.segments) {
    if (seen.has(clip.id) || start.tick !== clip.start || end.tick <= start.tick || !matchesDuration(clip, end.tick)) return false;
    if (prev && (tracks[prev.track] - tracks[clip.track] || prev.lane - clip.lane || prev.start - clip.start ||
      (prev.id < clip.id ? -1 : 1)) >= 0) return false;
    seen.add(clip.id);
    prev = clip;
  }
  return true;
}
