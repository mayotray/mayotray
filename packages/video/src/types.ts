import type { Ctx, PortableTzVersion, Tx } from "@mayotray/host";

export type { Ctx, Tx } from "@mayotray/host";

export const ENGINE = "mayotray.video/1";
export const SCHEMA = 1;
export const TICKS_PER_SECOND = 35_280_000;
export type WasmSource = WebAssembly.Module | BufferSource;
export type VideoContext = Ctx & { timeZone: "UTC"; tzVersion: PortableTzVersion };

export type Rate = { num: number; den: number };
export type Geometry = {
  width: number;
  height: number;
  sar: Rate;
  rotation: 0 | 90 | 180 | 270;
  mirrorX: boolean;
  mirrorY: boolean;
};
export type Asset = { digest: string; duration: number; geometry: Geometry };
export type Track = "video" | "audio" | "caption";
export type Interpolation = "step" | "linear" | "easeIn" | "easeOut" | "easeInOut";
export type Keyframe = { at: number; value: number; interpolation: Interpolation };
export type Curve = { property: "opacity" | "gain" | "x" | "y"; points: readonly Keyframe[] };
export type Clip = {
  id: string;
  digest: string;
  sourceIn: number;
  sourceOut: number;
  start: number;
  rate: Rate;
  track: Track;
  lane: number;
  curves: readonly Curve[];
  offset: number;
};
export type ClipInput = Omit<Clip, "curves" | "offset">;
export type Marker = { id: string; lock: "timeline" | "source"; digest: string; at: number; label: string };

export type Snapshot = {
  engine: typeof ENGINE;
  schema: typeof SCHEMA;
  ctx: VideoContext;
  tx: Tx;
  assets: readonly Asset[];
  clips: readonly Clip[];
  markers: readonly Marker[];
};
export type Change<T> = { id: string; before: T | null; after: T | null };
type Changes = {
  assets: readonly Change<Asset>[];
  clips: readonly Change<Clip>[];
  markers: readonly Change<Marker>[];
};
export type Edit =
  | { op: "addAsset"; asset: Asset }
  | { op: "placeClip"; clip: ClipInput }
  | { op: "trim"; id: string; sourceIn: number; sourceOut: number }
  | { op: "split"; id: string; rightId: string; at: number }
  | { op: "move"; id: string; start: number; lane: number }
  | { op: "ripple"; track: Track; lane: number; at: number; delta: number }
  | { op: "setKeyframes"; id: string; curves: readonly Curve[] }
  | { op: "addMarker"; marker: Marker }
  | { op: "removeClip"; id: string }
  | ({ op: "restore" } & Changes);

type InputKind = "asset" | "clip" | "marker";
export type VideoSelector<K extends InputKind | "segment" = InputKind | "segment"> = {
  element: { named: { namespace: `mayotray.video.${K}`; key: string } };
};
export type MutationDiff = Changes & {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: readonly VideoSelector<InputKind>[];
  recomputedDependents: readonly VideoSelector<"segment">[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff; inverse: Edit[] };

export type MapTimeQuery = { id: string; from: "timeline" | "source"; at: number };
export type CurveSelector = { id: string; property: Curve["property"] };
export type SampleCurveQuery = CurveSelector & { at: number };
export type PreparedCurve = (at: number) => { value: number };
export type AffectedRangesQuery = { digest: string; sourceIn: number; sourceOut: number };
export type Fraction = { num: string; den: string };
export type AffectedRange = { id: string; start: Fraction; end: Fraction };
export type Profile = { fps: Rate; sampleRate: number; rounding: "nearest" | "floor" | "ceil" };
export type Position = { exact: Fraction; rounded: number };
export type Boundary = { tick: number; frame: Position; sample: Position };
export type Segment = { clip: Clip; geometry: Geometry; start: Boundary; end: Boundary };
export type Plan = { v: 1; profile: Profile; ticksPerSecond: typeof TICKS_PER_SECOND; segments: readonly Segment[] };
