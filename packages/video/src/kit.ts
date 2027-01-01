import { canonical, HostError, loadEngine } from "@mayotray/host";
import type { Ctx, EngineInfo, Kit, Tx } from "@mayotray/host";
import { affectedRanges, check, curveSample, fields, fraction, inverse, mutationDiff, plan, snapshot, tx } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type {
  AffectedRange, AffectedRangesQuery, CurveSelector, Edit, Fraction, MapTimeQuery, Mutation, MutationDiff, Plan, PreparedCurve, Profile,
  SampleCurveQuery, Snapshot, WasmSource,
} from "./types.js";

export const videoWasmUrl = (() => {
  try { return new URL("./wasm/video.wasm", import.meta.url); } catch { return undefined; }
})();
export type VideoInfo = EngineInfo & { kit: "mayotray.video"; schema: 1 };

type State = { state: Snapshot };
type MutationInput = State & { baseTx: Tx; ctx: Ctx };

export interface VideoKit extends Kit<Snapshot, Edit, MutationDiff, never> {
  info(): VideoInfo;
  init(input: { ctx: Ctx; names?: never[] }): State;
  apply(input: MutationInput & { edits: readonly Edit[] }): Mutation;
  transition(input: MutationInput & { target: Snapshot }): Mutation;
  mapTime(input: State & MapTimeQuery): Fraction;
  sampleCurve(input: State & SampleCurveQuery): { value: number };
  prepareCurve(input: State & CurveSelector): PreparedCurve;
  affectedRanges(input: State & AffectedRangesQuery): AffectedRange[];
  compile(input: State & { profile: Profile }): Plan;
}

const simpleRefusals = [
  "InvalidRequest", "InvalidContext", "UnsupportedVersion", "EngineMismatch", "LimitExceeded", "InvalidRate",
  "InvalidSpan", "InvalidGeometry", "InvalidCurve", "InvalidMarker", "DuplicateId", "UnknownId", "Overlap",
  "InexactCut", "Overflow", "InvalidRestore",
] as const;
export type VideoErrorCode = typeof simpleRefusals[number] | "Conflict";

export class VideoError extends HostError {
  constructor(override readonly code: VideoErrorCode, details: Record<string, unknown> = {}, options?: ErrorOptions) {
    super(code, details, options);
    this.name = "VideoError";
  }
}

function refusal(code: string, details: Record<string, unknown>): VideoError {
  if (code === "Conflict") check(fields(details, "headTx") && tx(details.headTx));
  else check(simpleRefusals.some(candidate => candidate === code) && fields(details));
  return new VideoError(code as VideoErrorCode, details);
}

const capabilities = ["affectedRanges", "apply", "compile", "fork", "init", "mapTime", "sampleCurve", "transition", "validate"];

export function createVideo({ wasm }: { wasm: WasmSource }): VideoKit {
  const engine = loadEngine(wasm, { kit: "mayotray.video" });
  const { info } = engine;
  check(capabilities.every(op => info.capabilities.includes(op)));

  function call(op: string, input: object): unknown {
    if (input === null || typeof input !== "object" || Array.isArray(input) ||
      Object.hasOwn(input, "op") || Object.hasOwn(input, "v")) throw new VideoError("InvalidRequest");
    let reply;
    try {
      const request = Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input));
      reply = engine.run(request);
    } catch (error) {
      if (error instanceof TypeError) throw new VideoError("InvalidRequest", {}, { cause: error });
      throw error;
    }
    if (!reply.ok) throw refusal(reply.code, reply.details);
    return reply.value;
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | State): State {
    const value = call(op, input);
    check(fields(value, "state") && snapshot(value.state) && value.state.tx === "0");
    const expected = "state" in input ? { ...input.state, tx: "0" } : {
      ...value.state, ctx: input.ctx, assets: [], clips: [], markers: [],
    };
    check(canonical(value.state) === canonical(expected));
    return { state: value.state };
  }

  function mutate(op: "apply" | "transition", input: MutationInput): Mutation {
    const value = call(op, input);
    check(fields(value, "state", "diff", "inverse") && snapshot(value.state) && mutationDiff(value.diff, value.state) &&
      input.state.tx === input.baseTx && value.diff.baseTx === input.baseTx && value.diff.tx === value.state.tx &&
      canonical(value.state.ctx) === canonical(input.ctx) && inverse(value.inverse, value.diff));
    return { state: value.state, diff: value.diff, inverse: value.inverse };
  }

  function sampleCurve(input: State & SampleCurveQuery) {
    const value = call("sampleCurve", input);
    check(curveSample(value, input.property));
    return value;
  }

  function prepareCurve(input: State & CurveSelector): PreparedCurve {
    if (!fields(input, "state", "id", "property")) throw new VideoError("InvalidRequest");
    const { id, property } = input;
    const { state } = genesis("fork", { state: input.state });
    const clip = state.clips.find(c => c.id === id);
    if (!clip) throw new VideoError("UnknownId");
    const curve = clip.curves.find(c => c.property === property);
    if (!curve) throw new VideoError("InvalidCurve");
    const asset = state.assets.find(a => a.digest === clip.digest);
    check(asset);
    const base = { ...state, assets: [asset], clips: [], markers: [] };
    const target = { ...clip, curves: [] };
    const { points } = curve;
    return at => {
      if (!Number.isSafeInteger(at)) throw new VideoError("InvalidRequest");
      const time = target.offset + at;
      let lo = 0, hi = points.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (points[mid]!.at < time) lo = mid + 1;
        else hi = mid;
      }
      const window = points.slice(Math.max(0, lo - 1), lo + 1);
      const clips = [{ ...target, curves: [{ property, points: window }] }];
      return sampleCurve({ state: { ...base, clips }, id, property, at });
    };
  }

  return {
    info: () => info,
    init(input) {
      if (fields(input, "ctx", "names") && Array.isArray(input.names) && input.names.length === 0) {
        return genesis("init", { ctx: input.ctx });
      }
      if (!fields(input, "ctx")) throw new VideoError("InvalidRequest");
      return genesis("init", input);
    },
    validate(input) {
      const value = call("validate", input);
      check(fields(value, "tx") && tx(value.tx) && value.tx === input.state.tx);
      return { tx: value.tx };
    },
    apply: input => mutate("apply", input),
    transition: input => mutate("transition", input),
    fork: input => genesis("fork", input),
    mapTime(input) {
      const value = call("mapTime", input);
      check(fraction(value));
      return value;
    },
    sampleCurve,
    prepareCurve,
    affectedRanges(input) {
      const value = call("affectedRanges", input);
      check(affectedRanges(value));
      return value;
    },
    compile(input) {
      const value = call("compile", input);
      check(plan(value) && canonical(value.profile) === canonical(input.profile) && value.segments.length === input.state.clips.length);
      return value;
    },
    toRows,
    fromRows,
    validateDiff: (value, baseTx, tx) => mutationDiff(value) && value.baseTx === baseTx && value.tx === tx,
  };
}

export async function renderCacheKey(value: Plan): Promise<string> {
  let text;
  try {
    text = canonical(value);
  } catch (error) {
    if (error instanceof TypeError) throw new VideoError("InvalidRequest", {}, { cause: error });
    throw error;
  }
  if (!plan(value)) throw new VideoError("InvalidRequest");
  const bytes = new TextEncoder().encode(text);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `sha256:${Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("")}`;
}
