import { createHash } from "node:crypto";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { canonical, compileBuild, MemoryStorage } from "@mayotray/host";
import { createDurableVideo, createVideo, renderCacheKey, TICKS_PER_SECOND as second, VideoError } from "@mayotray/video";
import type { ClipInput, Edit, Interpolation, Profile, Snapshot } from "@mayotray/video";
import { loadVideoWasm } from "@mayotray/video/node";
import { expect, it } from "vitest";

const video = createVideo({ wasm: loadVideoWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const digest = `sha256:${"a".repeat(64)}`;
const rate = { num: 1, den: 1 };
const geometry = { width: 720, height: 480, sar: { num: 8, den: 9 }, rotation: 270, mirrorX: false, mirrorY: true } as const;
const asset = { digest, geometry, duration: 60 * second };
const profile: Profile = { fps: { num: 24_000, den: 1001 }, sampleRate: 48_000, rounding: "nearest" };
const initial = video.init({ ctx }).state;
const add: Edit = { op: "addAsset", asset };
const place = (overrides: Partial<ClipInput> = {}): Edit => ({
  op: "placeClip",
  clip: { digest, id: "a", lane: 0, track: "video", start: 100, rate, sourceIn: 20, sourceOut: 1020, ...overrides },
});
const apply = (state: Snapshot, ...edits: Edit[]) => video.apply({ state, baseTx: state.tx, ctx, edits });

function oracle(tick: number, num: number, den: number, policy: Profile["rounding"]) {
  const n = BigInt(tick) * BigInt(num);
  const d = BigInt(second) * BigInt(den);
  const bias = policy === "floor" ? 0n : policy === "ceil" ? d - 1n : d / 2n;
  let a = n, b = d;
  while (b) [a, b] = [b, a % b];
  return { exact: { num: String(n / a), den: String(d / a) }, rounded: Number((n + bias) / d) };
}

it("rounds absolute cuts, never individual durations: 36 independent 25-cut BigInt oracles", () => {
  let trials = 0, witnesses = 0;
  for (const fps of [profile.fps, { num: 30_000, den: 1001 }, { num: 25, den: 1 }, { num: 60_000, den: 1001 }]) {
    for (const sampleRate of [48_000, 44_100, 96_000]) {
      for (const rounding of ["nearest", "floor", "ceil"] as const) {
        const edits: Edit[] = [];
        let total = 0, naive = 0;
        const cuts = [0];
        for (let i = 0; i < 25; i++) {
          const length = 1_471_470 + (i * 17_063 + trials * 33_149) % 723_489;
          const speed = [{ num: 3, den: 1 }, rate, { num: 2, den: 1 }][i % 3]!;
          const sourceIn = second + 71 * i;
          edits.unshift(place({ id: `cut-${i}`, start: total, sourceIn, sourceOut: sourceIn + length * speed.num, rate: speed }));
          naive += oracle(length, sampleRate, 1, rounding).rounded;
          total += length;
          cuts.push(total);
        }
        const { state } = apply(initial, add, ...edits);
        const { segments } = video.compile({ state, profile: { fps, sampleRate, rounding } });
        const boundaries = cuts.map(tick => ({
          tick, frame: oracle(tick, fps.num, fps.den, rounding), sample: oracle(tick, sampleRate, 1, rounding),
        }));
        expect(segments.map(s => s.start)).toEqual(boundaries.slice(0, -1));
        expect(segments.map(s => s.end)).toEqual(boundaries.slice(1));
        const samples = segments.reduce((sum, { start, end }) => sum + end.sample.rounded - start.sample.rounded, 0);
        expect(samples - oracle(total, sampleRate, 1, rounding).rounded).toBe(0);
        if (naive !== samples) witnesses++;
        trials++;
      }
    }
  }
  expect(trials).toBe(36);
  expect(witnesses).toBeGreaterThan(24);
});

it("canonicalizes asset order and pins only rendered content, geometry, edits and profile in SHA-256", async () => {
  const other = { ...asset, digest: `sha256:${"0".repeat(64)}` };
  const spare: Edit = { op: "addAsset", asset: other };
  const clips = [place({ track: "caption", id: "text" }), place({ track: "audio", id: "music" }),
    place({ lane: 3, id: "overlay" }), place()];
  const first = apply(initial, add, spare, ...clips);
  expect(apply(initial, spare, add, ...clips.toReversed())).toEqual(first);
  const { state, diff } = first;
  expect(video.fromRows(video.toRows(state).reverse())).toEqual(state);
  expect(video.validateDiff!(diff, "0", "1")).toBe(true);
  expect(video.validateDiff!({ ...diff, changedInputs: [] }, "0", "1")).toBe(false);
  const unchanged = diff.clips.map(change => ({ ...change, before: change.after }));
  expect(video.validateDiff!({ ...diff, clips: unchanged }, "0", "1")).toBe(false);
  expect(video.validateDiff!(diff, "1", "2")).toBe(false);
  const plan = video.compile({ state, profile });
  expect(plan.segments.map(s => s.clip.id)).toEqual(["a", "overlay", "music", "text"]);
  expect(plan.segments.every(s => s.geometry.rotation === 270 && s.geometry.sar.num === 8)).toBe(true);
  const key = await renderCacheKey(plan);
  expect(key).toBe(`sha256:${createHash("sha256").update(canonical(plan)).digest("hex")}`);
  expect(await renderCacheKey(video.compile({ profile, state: apply(initial, add, ...clips).state }))).toBe(key);
  expect(await renderCacheKey(video.compile({ state, profile: { ...profile, rounding: "floor" } }))).not.toBe(key);
  const replacement = apply(initial, spare, ...clips.map(e =>
    e.op === "placeClip" ? place({ ...e.clip, digest: other.digest }) : e));
  expect(await renderCacheKey(video.compile({ state: replacement.state, profile }))).not.toBe(key);
});

it("reverts and replays a digest re-added with a different duration", async () => {
  const live = createDurableVideo({ wasm: compileBuild(loadVideoWasm()), store: {
    storage: new MemoryStorage(), doc: "cut", actor: "editor", requireBuild: true, authorize: () => true,
    brain: createBrain({ wasm: loadBrainWasm() }), sampleContext: () => ctx,
  } });
  const original = { ...asset, duration: 100 };
  const later = { ...asset, duration: 200 };
  await live.create({ requestId: "create" });
  const start = await live.pin();
  await live.apply({ requestId: "first", baseTx: "0", edits: [{ op: "addAsset", asset: original }] });
  await live.revertTo({ requestId: "clear", baseTx: "1", tx: "0" });
  await live.apply({ requestId: "second", baseTx: "2", edits: [{ op: "addAsset", asset: later }] });
  await live.revertTo({ requestId: "restore", baseTx: "3", tx: "1" });
  const snapshot = await live.snapshot();
  expect(snapshot.state).toEqual({ ...initial, assets: [original], tx: "4" });
  const { changes } = await live.changesSince({ tx: "3" });
  expect(changes[0]!.diff).toMatchObject({
    assets: [{ id: digest, before: later, after: original }], clips: [], markers: [],
    changedInputs: [{ element: { named: { namespace: "mayotray.video.asset", key: digest } } }],
    recomputedDependents: [],
  });
  const end = await live.pin();
  expect(await live.reexecute(await live.slice(start.tx), { start, end })).toEqual({ grade: "re-execute", ...snapshot });
  expect(() => apply(snapshot.state, { op: "addAsset", asset: later }))
    .toThrowError(expect.objectContaining({ code: "DuplicateId" }));
});

it("invalidates segments using restored geometry without rewriting their clips and guards the inverse", () => {
  const other = { ...asset, digest: `sha256:${"b".repeat(64)}` };
  const shared: Edit[] = [{ op: "addAsset", asset: other }, place(), place({ id: "c", digest: other.digest, lane: 2 })];
  const { state } = apply(initial, add, ...shared, place({ id: "b", lane: 1 }));
  const resized = { ...asset, geometry: { ...geometry, width: 800 } };
  const target = apply(initial, { op: "addAsset", asset: resized }, ...shared, place({ id: "b", lane: 3 })).state;
  const restored = video.transition({ state, baseTx: state.tx, ctx, target });
  const { clips, recomputedDependents } = restored.diff;
  expect(clips.map(change => change.id)).toEqual(["b"]);
  expect(recomputedDependents.map(change => change.element.named.key)).toEqual(["a", "b"]);
  expect(video.validateDiff!(restored.diff, "1", "2")).toBe(true);
  const missing = { ...restored.diff, recomputedDependents: recomputedDependents.slice(0, 1) };
  expect(video.validateDiff!(missing, "1", "2")).toBe(false);
  expect(video.compile({ state: restored.state, profile }).segments[0]!.geometry.width).toBe(800);
  expect(apply(restored.state, ...restored.inverse).state).toEqual({ ...state, tx: "3" });
  expect(() => apply({ ...restored.state, assets: state.assets }, ...restored.inverse))
    .toThrowError(expect.objectContaining({ code: "InvalidRestore" }));
});

it("projects source intersections across uses; source markers follow content and timeline markers stay put", () => {
  const base = apply(initial, add, place({ rate: { num: 2, den: 3 } }), place({ id: "b", lane: 2 }),
    { op: "addMarker", marker: { id: "cue", at: 25, digest, lock: "source", label: "cue" } },
    { op: "addMarker", marker: { id: "chapter", at: 130, digest: "", lock: "timeline", label: "title" } });
  const changed = apply(base.state,
    { op: "move", id: "a", lane: 1, start: 150 },
    { op: "trim", id: "b", sourceIn: 40, sourceOut: 300 },
    { op: "ripple", track: "video", lane: 1, at: 150, delta: 30 });
  const { state, diff } = changed;
  expect(state.markers).toEqual(base.state.markers);
  expect(video.mapTime({ state, id: "a", from: "source", at: 25 })).toEqual({ num: "375", den: "2" });
  expect(video.mapTime({ state, id: "a", from: "timeline", at: 183 })).toEqual({ num: "22", den: "1" });
  expect(video.affectedRanges({ state, digest, sourceIn: 25, sourceOut: 42 })).toEqual([
    { id: "a", start: { num: "375", den: "2" }, end: { num: "213", den: "1" } },
    { id: "b", start: { num: "100", den: "1" }, end: { num: "102", den: "1" } },
  ]);
  expect(diff.changedInputs.map(i => i.element.named.key)).toEqual(["a", "b"]);
  expect(diff.recomputedDependents.map(i => i.element.named.key)).toEqual(["a", "b"]);
  expect(apply(state, ...changed.inverse).state).toEqual({ ...base.state, tx: "3" });
  expect(() => apply(base.state, ...changed.inverse)).toThrowError(expect.objectContaining({ code: "InvalidRestore" }));
  expect(video.fork({ state: apply(base.state, ...base.inverse).state }).state).toEqual(initial);
  const noop = apply(state, place({ id: "temp", lane: 10 }), { op: "removeClip", id: "temp" });
  expect(noop.diff.changedInputs).toEqual([]);
  expect(noop.diff.recomputedDependents).toEqual([]);
});

for (const [interpolation, quarter, threeQuarters] of [
  ["step", 0, 0], ["linear", 250_000, 750_000], ["easeIn", 62_500, 562_500],
  ["easeOut", 437_500, 937_500], ["easeInOut", 125_000, 875_000],
] as const satisfies readonly [Interpolation, number, number][]) {
  it(`preserves ${interpolation} across a non-keyframe split and exact inverse`, () => {
    const edited = apply(initial, add, place(), { op: "setKeyframes", id: "a", curves: [{
      property: "opacity", points: [{ at: 0, interpolation, value: 0 }, { at: 1000, interpolation, value: 1_000_000 }],
    }] });
    const cut = apply(edited.state, { op: "split", id: "a", rightId: "b", at: 451 });
    const sample = (state: Snapshot, id: string, at: number) => video.sampleCurve({ state, id, property: "opacity", at }).value;
    const left = video.prepareCurve({ state: cut.state, id: "a", property: "opacity" });
    const right = video.prepareCurve({ state: cut.state, id: "b", property: "opacity" });
    expect(sample(cut.state, "a", 250)).toBe(quarter);
    expect(sample(cut.state, "b", 399)).toBe(threeQuarters);
    expect(cut.state.clips[1]!.offset).toBe(351);
    expect(sample(cut.state, "a", 351)).toBe(sample(cut.state, "b", 0));
    for (const t of [0, 99, 350, 351, 352, 799, 1000]) {
      const value = t < 351 ? sample(cut.state, "a", t) : sample(cut.state, "b", t - 351);
      expect(value).toBe(sample(edited.state, "a", t));
      expect((t < 351 ? left(t) : right(t - 351)).value).toBe(value);
    }
    const undo = apply(cut.state, ...cut.inverse);
    expect(canonical({ ...undo.state, tx: edited.state.tx })).toBe(canonical(edited.state));
    expect(apply(undo.state, ...undo.inverse).state).toEqual({ ...cut.state, tx: "4" });
  });
}

it("refuses invalid batches without mutation or an ABI trap", () => {
  const { state } = apply(initial, add, place());
  const original = canonical(state);
  const point = { at: 10, value: 1, interpolation: "linear" } as const;
  for (const [edit, code] of [
    [place({ id: "b" }), "Overlap"],
    [place({ id: "b", sourceOut: asset.duration + 1 }), "InvalidSpan"],
    [place({ id: "b", rate: { num: 1, den: 0 } }), "InvalidRate"],
    [place({ id: "b", rate: { num: 3, den: 1 } }), "InexactCut"],
    [{ op: "setKeyframes", id: "a", curves: [{ property: "opacity", points: [point, point] }] }, "InvalidCurve"],
    [{ op: "move", id: "a", lane: 0, start: Number.MAX_SAFE_INTEGER }, "Overflow"],
    [{ op: "addAsset", asset: { ...asset, digest: "file.mov" } }, "InvalidRequest"],
    [{ op: "addAsset", asset: { ...asset, path: "/media" } } as Edit, "InvalidRequest"],
    [{ op: "addMarker", marker: { id: "m", at: 0, lock: "timeline", digest, label: "" } }, "InvalidMarker"],
  ] as const satisfies readonly [Edit, string][]) {
    expect(() => apply(state, { op: "move", id: "a", lane: 0, start: 120 }, edit))
      .toThrowError(expect.objectContaining({ code, name: "VideoError" }));
    expect(canonical(state)).toBe(original);
  }
  expect(() => video.apply({ state, baseTx: "0", ctx, edits: [] }))
    .toThrowError(expect.objectContaining({ code: "Conflict", details: { headTx: "1" } }));
  expect(() => video.compile({ state, profile: { ...profile, sampleRate: 0 } })).toThrow(VideoError);
  expect(() => video.mapTime({ state, id: "a", at: 1100, from: "timeline" })).toThrow(VideoError);
  const malformed = JSON.parse(canonical(state));
  delete malformed.clips[0].offset;
  expect(() => video.validate({ state: malformed })).toThrow(VideoError);
  expect(() => video.fork({ state: malformed })).toThrow(VideoError);
  expect(video.validate({ state })).toEqual({ tx: "1" });
});

it("samples 8192 ordered keys at endpoints, exact keys and interval ties; refuses 8193", () => {
  const state = apply(initial, add, place({ sourceIn: 0, sourceOut: 16_386 })).state;
  const keys = (length: number): Edit => ({
    op: "setKeyframes", id: "a", curves: [{ property: "x", points: Array.from({ length }, (_, i) => ({
      at: 2 * i + 1, value: i - 4096, interpolation: i === 4097 ? "step" : "linear",
    })) }],
  });
  const keyed = apply(state, keys(8192)).state;
  const sample = (at: number) => video.sampleCurve({ state: keyed, id: "a", property: "x", at }).value;
  const times = [0, 1, 2, 8192, 8193, 8194, 8196, 8197, 16_383, 16_386];
  const expected = [-4096, -4096, -4096, -1, 0, 1, 1, 2, 4095, 4095];
  expect(times.map(sample)).toEqual(expected);
  const prepared = video.prepareCurve({ state: keyed, id: "a", property: "x" });
  expect(times.map(at => prepared(at).value)).toEqual(expected);
  expect(() => apply(state, keys(8193))).toThrowError(expect.objectContaining({ code: "LimitExceeded" }));
});

it("prepares a detached curve only after validating the entire snapshot", () => {
  const { state } = apply(initial, add, place(), place({ id: "unused", lane: 1 }), {
    op: "setKeyframes", id: "a", curves: [
      { property: "x", points: [{ at: 100, value: -5, interpolation: "step" }] },
      { property: "y", points: [{ at: 0, value: 2, interpolation: "linear" }] },
    ],
  });
  const query = { state, id: "a", property: "x" } as const;
  const sample = video.prepareCurve(query);
  expect(() => video.prepareCurve({ ...query, id: "missing" })).toThrowError(expect.objectContaining({ code: "UnknownId" }));
  expect(() => video.prepareCurve({ ...query, property: "opacity" })).toThrowError(expect.objectContaining({ code: "InvalidCurve" }));
  state.clips[1]!.rate.den = 0;
  expect(() => video.prepareCurve(query)).toThrowError(expect.objectContaining({ code: "InvalidRate" }));
  state.clips[0]!.curves[0]!.points[0]!.value = 800;
  state.clips[0]!.sourceOut = 501;
  state.assets[0]!.duration = 0;
  state.ctx.seed = "invalid";
  expect([100, 1000, 0].map(at => sample(at).value)).toEqual([-5, -5, -5]);
  for (const at of [-1, 1001]) expect(() => sample(at)).toThrowError(expect.objectContaining({ code: "InvalidCurve" }));
  expect(() => sample(1.5)).toThrowError(expect.objectContaining({ code: "InvalidRequest" }));
});

it("refuses noncanonical render plans with a typed error instead of a raw TypeError", async () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  for (const value of [{ bad: 1n }, undefined, cyclic, { text: "\ud800" }, new Date(0), { at: NaN }, {}]) {
    const error = await renderCacheKey(value as never).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(VideoError);
    expect(error).toMatchObject({ code: "InvalidRequest" });
  }
});
