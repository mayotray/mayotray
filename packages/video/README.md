# @mayotray/video

Compile an edit decision list into a reproducible render plan without opening a media file. This experimental `kind: "primitive"` SDK runs `mayotray.video/1` in a zero-import WebAssembly module. A plan describes the **cuts**, not the encoded output.

## Cut one shot into two

From the workspace, run `pnpm install --frozen-lockfile && pnpm build`. Run this ESM example inside `packages/video`, or use the built package tarball and its `@mayotray/host` dependency.

```js
import assert from "node:assert/strict";
import { createVideo, renderCacheKey, TICKS_PER_SECOND as second } from "@mayotray/video";
import { loadVideoWasm } from "@mayotray/video/node";

const video = createVideo({ wasm: loadVideoWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const digest = `sha256:${"a".repeat(64)}`;
const rate = { num: 1, den: 1 };
const geometry = { width: 640, height: 360, sar: rate, rotation: 0, mirrorX: false, mirrorY: false };
const { state } = video.apply({
  ...video.init({ ctx }), ctx, baseTx: "0", edits: [
    { op: "addAsset", asset: { digest, duration: 3 * second, geometry } },
    { op: "placeClip", clip: {
      id: "intro", digest, sourceIn: second, sourceOut: 3 * second, rate,
      start: 0, track: "video", lane: 0,
    } },
  ],
});
const cut = video.apply({ state, ctx, baseTx: state.tx, edits: [
  { op: "split", id: "intro", rightId: "tail", at: second + 401 },
] });
const profile = { fps: { num: 24000, den: 1001 }, sampleRate: 48000, rounding: "nearest" };
const plan = video.compile({ state: cut.state, profile });
const [left, right] = plan.segments;
assert.deepEqual(left.end, right.start);
assert.equal(left.end.sample.rounded, 48001);
assert.equal(right.end.sample.rounded, 96000);
assert.equal(right.clip.sourceIn, 2 * second + 401);
assert.equal((await renderCacheKey(plan)).length, 71);
const undo = video.apply({ state: cut.state, ctx, baseTx: cut.state.tx, edits: cut.inverse });
assert.deepEqual(undo.state, { ...state, tx: "3" });
```

The browser-clean root takes `{ wasm }` as bytes or a compiled `WebAssembly.Module`. Serve `@mayotray/video/wasm/video.wasm` at a trusted URL (also exposed as `videoWasmUrl` when resolvable). Only `/node` reads the installed file.

## Editing and time

- All positions are nonnegative safe-integer ticks at **35,280,000 ticks/second** (one 24000/1001 frame = 1,471,470 ticks; one 48 kHz sample = 735 ticks). A clip uses `[sourceIn, sourceOut)` at `rate.num / rate.den` source ticks per timeline tick. The placement is `[start, start + (sourceOut − sourceIn) × den / num)`. Rates and sample aspect ratios are positive, reduced fractions with components ≤ 1,000,000. Unrepresentable cut ticks fail with `InexactCut` rather than snapping. Output clocks may have fractional boundaries.
- `mapTime({state,id,from,at})` maps an interior tick from `"source"` or `"timeline"` to an exact `{num,den}` with decimal strings. `affectedRanges({state,digest,sourceIn,sourceOut})` clips a source change to every use of that digest and returns exact timeline intervals by clip ID. Touching endpoints do not intersect.
- `addAsset` pins duration and geometry by immutable `sha256:` plus 64 lowercase hex characters. `placeClip` uses an independent ID. IDs match `[A-Za-z0-9_.-]{1,96}`. `video`, `audio` and `caption` tracks each have lanes 0–255. Overlap within a track/lane is refused at batch end. Other lanes may overlap; gaps are valid.
- `trim` replaces source bounds without moving `start`. On animated clips it advances the curve offset with the leading cut; extending before curve origin is refused. `split` takes an absolute timeline `at` and a new `rightId`. `move` sets `start` and `lane`; `ripple` shifts starts ≥ `at` on one track/lane by signed `delta`. `removeClip` leaves the asset intact.
- `setKeyframes` replaces a clip's `curves` and resets its offset. Use one curve per `property`: `gain` (audio, 0–16,000,000 ppm), `opacity` (visual, 0–1,000,000 ppm), `x` or `y` (visual, ±1,000,000 pixels). Points `{at,value,interpolation}` use strictly increasing local ticks from zero through duration; duplicate times are refused. The left point selects `step`, `linear`, quadratic `easeIn`, `easeOut` or symmetric quadratic `easeInOut`. Hold the nearest endpoint outside the keyed interval. `sampleCurve({state,id,property,at})` returns `{value}` rounded once to nearest integer, ties away from zero. Both split halves retain the original curve, evaluated at `offset + localTick`.
- `addMarker` accepts `{id,label,lock,at,digest}`. A `source` marker stays at an asset tick; resolve each visible occurrence through `mapTime`. A `timeline` marker has empty digest and stays at its absolute tick across moves and ripples. Markers are annotations, not rendered captions.

`apply` returns a fresh state, sparse before/after `diff` and a single guarded `restore` edit in `inverse`. Submit that inverse alone against the result to undo; it checks the expected rows and advances history. Net-zero changes emit no selectors. `changedInputs` names assets, clips and markers; `recomputedDependents` names affected segments. `VideoError` includes a typed `code` such as `Conflict`, `InvalidSpan`, `Overlap`, `InvalidRate` or `Overflow`. No partial result is committed. Limits: 1,024 rows per collection, 4,096 edits, 8,192 total points, 512 UTF-8 bytes per label, 1 MiB canonical snapshot, 8 MiB ABI frame.

## Render plan and optional renderer

Plan `v: 1` orders segments by track (video, audio, caption), lane, start, ID. Each segment carries its source selection, curve filters, display geometry and two absolute boundaries. Each boundary holds the exact reduced frame and sample positions plus `rounded` (`nearest` with ties up, `floor`, or `ceil`). Subtract **rounded endpoints** to obtain a length. Never round each clip's duration. Very short clips can cover zero output units. `renderCacheKey(plan)` hashes canonical plan bytes with WebCrypto SHA-256, including the profile, transforms and referenced digests but not unused assets, history, or markers.

```js
import { lowerFFmpeg } from "@mayotray/video/ffmpeg";
const { inputs, filterComplex, maps } = lowerFFmpeg(plan);
```

This helper returns data only. Resolve each digest in `inputs` order to one verified input (`-noautorotate -i`), pass `filterComplex` as one `-filter_complex` argument and each label in `maps` as a separate `-map` value. Pass arguments directly, not through a shell. Use the first matching streams, with timestamps relative to the stream start, and at least one decoded frame per video cut. Rotation is clockwise, then mirrors apply on display axes; quarter turns invert SAR. The adapter trims or pads tails with the last frame or silence to meet the rounded lengths. It accepts gapless unit-speed video/audio from tick zero, one lane per track, compatible display geometry and nonempty rounded cuts. Unsupported plans (including captions or curves) throw `RangeError`.

## History, tools and native use

`createDurableVideo({ wasm: compileBuild(bytes), store })` accepts `compileBuild` from `@mayotray/host` and forwards strict options such as `requireBuild: true`, `archive` and `resolveKit` in `store`. Use `slice` and detached `reexecute` with trusted pins. Historical `mapTime` and `sampleCurve` take `tx` alongside the tick `at`; `compile` and `affectedRanges` use `at` for the revision. The kit exposes `toRows`, `fromRows` and `validateDiff`.

`@mayotray/video/tools.json` describes inspect, audit, trace, impact, preview and compile. The CLI accepts `--kind video`, `--target` queries for trace/impact, and a profile via `--query` on audit/preview. History uses the shared log, diff, replay, verify and lineage commands.

Blood `0.0.26`: use the checked-out `blood/mayotray_video` workspace package. The release command format below follows the package version; the existing `v0.1.0` tag predates video. Substitute a reviewed revision containing this directory before running it.

```sh
blood pkg add --path blood/mayotray_video --name mayotray.video github:mayotray/mayotray@v0.1.0
```

## Trust Boundary

The engine checks declared metadata, timeline invariants and arithmetic; it cannot verify media bytes, stream layout, codecs or permissions. The host must hash the actual media, validate its metadata, authorize access, persist history and retain trusted pins. Execute renderers in a bounded environment and include renderer builds and encoding options in any encoded-file cache. A plan key identifies the recipe, not the rendered bytes.
