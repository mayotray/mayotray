# @mayotray/video

Compile an edit decision list into a reproducible render plan without opening a media file. This experimental `kind: "primitive"` SDK runs `mayotray.video/1` in a zero-import WebAssembly module. A plan describes the **cuts**, not the encoded output.

## Cut one shot into two

Install the SDK with `npm install @mayotray/video`. Run the example as an ES module.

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

Curve lookup uses binary search over ordered points, including exact keys next to a step. The stateless `sampleCurve` call still serializes and validates the whole snapshot, so its total cost grows with snapshot size. For repeated queries, prepare a read-only sampler once:

```js
const animated = video.apply({ state, ctx, baseTx: state.tx, edits: [
  { op: "setKeyframes", id: "intro", curves: [{ property: "opacity", points: [
    { at: 0, value: 0, interpolation: "easeIn" },
    { at: second, value: 1_000_000, interpolation: "step" },
  ] }] },
] });
const sample = video.prepareCurve({ state: animated.state, id: "intro", property: "opacity" });
assert.equal(sample(second / 2).value, 250_000);
assert.equal(sample(second).value, 1_000_000);
```

Preparation uses a validated Wasm `fork` to detach from the caller's snapshot. Each query sends just the selected clip, its asset and up to two bracketing keys through `sampleCurve`; interpolation, bounds checks and rounding stay in Blood. The sampler keeps its original values across edits. Prepare a new one to follow a new revision, or use `await durable.prepareCurve({ id, property, tx })` to sample a historical revision.

`apply` returns a fresh state, sparse before/after `diff` and a single guarded `restore` edit in `inverse`. Submit that inverse alone against the result to undo; it checks the expected rows and advances history. Net-zero changes emit no selectors. `changedInputs` names assets, clips and markers; `recomputedDependents` names affected segments. `VideoError` includes a typed `code` such as `Conflict`, `InvalidSpan`, `Overlap`, `InvalidRate` or `Overflow`. No partial result is committed. Limits: 1,024 rows per collection, 4,096 edits, 8,192 total points, 512 UTF-8 bytes per label, 1 MiB canonical snapshot, 8 MiB ABI frame.

## Render plan and optional renderer

Plan `v: 1` orders segments by track (video, audio, caption), lane, start, ID. Each segment carries its source selection, curve filters, display geometry and two absolute boundaries. Each boundary holds the exact reduced frame and sample positions plus `rounded` (`nearest` with ties up, `floor`, or `ceil`). Subtract **rounded endpoints** to obtain a length. Never round each clip's duration. Very short clips can cover zero output units. `renderCacheKey(plan)` hashes canonical plan bytes with WebCrypto SHA-256, including the profile, transforms and referenced digests but not unused assets, history, or markers.

```js
import { lowerFFmpeg } from "@mayotray/video/ffmpeg";
const { inputs, filterComplex, maps } = lowerFFmpeg(plan);
```

This helper returns data only. Resolve each digest in `inputs` order to one verified input (`-noautorotate -i`), pass `filterComplex` as one `-filter_complex` argument and each label in `maps` as a separate `-map` value. Pass arguments directly, not through a shell. Use the first matching streams, with timestamps relative to the stream start, and at least one decoded frame per video cut. Rotation is clockwise, then mirrors apply on display axes; quarter turns invert SAR.

Mix constant playback rates across cuts. After trimming to the source interval, the adapter scales video timestamps by `den/num` before frame-rate conversion and chains pitch-preserving audio `atempo` stages in `[0.5, 2]` to achieve `num/den`. For example, `3/1` uses `2` then `1.5`. Decoded content depends on the renderer: tempo processing can leave a short tail, especially on short clips. Each cut is trimmed or padded with the last frame or silence to meet its rounded timeline length. Video and audio must each be gapless from tick zero, use one lane per track, have compatible display geometry and cover nonempty rounded ranges. Curves and unsupported plans throw `RangeError`.

### Caption sidecars

Caption clips supply times, lanes and asset references, not text. Pass plain cue text by **clip ID** for each caption; `lowerFFmpeg` refuses caption tracks without it. For example, continuing the split above:

```js
import { exportCaptions } from "@mayotray/video/ffmpeg";
const captioned = video.apply({ state: cut.state, ctx, baseTx: cut.state.tx, edits: [
  { op: "placeClip", clip: {
    id: "greeting", digest, sourceIn: 0, sourceOut: 3 * second, rate: { num: 3, den: 2 },
    start: 0, track: "caption", lane: 0,
  } },
] });
const withText = video.compile({ state: captioned.state, profile });
const textById = { greeting: "Welcome!" };
const graph = lowerFFmpeg(withText, { captions: { format: "srt", textById } });
assert.equal(graph.captions[0].text, "1\n00:00:00,000 --> 00:00:02,000\nWelcome!\n\n");
const [vtt] = exportCaptions(withText, { format: "webvtt", textById });
assert.equal(vtt.text, "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nWelcome!\n\n");
```

Each `{ lane, format, text }` is a separate UTF-8 sidecar, in lane order. Save or mux these files yourself; no cue text enters the filter graph, and caption-only assets add no media inputs. `exportCaptions` also works without lowering audio or video. Gaps and concurrent lanes are allowed. The profile rounding policy applies to **absolute timeline ticks** at millisecond precision. Zero-length rounded cues, animated captions, missing text, blank lines, NUL and text over 4,096 UTF-8 bytes per cue are refused. Line endings normalize to LF. WebVTT escapes `&`, `<` and `>`; SRT preserves text verbatim except that `-->` is refused. Include the text and format in any sidecar cache key: `renderCacheKey` only covers the plan.

## Exchange cuts with an editor

The optional codecs take a `Snapshot` and an optional `Profile` (default: 24 fps, 48 kHz, nearest) and return **text**. Imports return a `Snapshot`. They run without Wasm, a DOM, Node APIs or additional packages. Use the split shot above for OTIO and FCPXML, and the unsplit shot for EDL because its boundaries align at 24 fps:

```js
import { exportOtio, importOtio } from "@mayotray/video/otio";
import { exportFcpxml, importFcpxml } from "@mayotray/video/fcpxml";
import { exportEdl, importEdl } from "@mayotray/video/edl";

const otio = exportOtio(cut.state, profile);
const xml = exportFcpxml(cut.state, profile);
for (const restored of [importOtio(otio), importFcpxml(xml)]) {
  assert.deepEqual(restored, cut.state);
  assert.equal(await renderCacheKey(video.compile({ state: restored, profile })), await renderCacheKey(plan));
}

const at24 = { ...profile, fps: { num: 24, den: 1 } };
assert.deepEqual(importEdl(exportEdl(state, at24)), state);
```

- **OpenTimelineIO** uses `Timeline.1`, a stack of video/audio tracks per lane, explicit gaps, `Clip.1` external references and `Marker.2` points. Whole frames use the project rate. The exact numerator and denominator in metadata drive the conversion, not the decimal display rate. Subframe times use the native 35,280,000 Hz clock. A linear time warp carries a constant playback speed.
- **FCPXML 1.11** uses rational seconds, for example `1001/24000s`. A full-length gap anchors connected asset clips: lanes 1–256 are video, −1 through −256 audio, and 257–512 disabled caption references. A linear `timeMap` records retiming. The bounded XML reader accepts this element and attribute vocabulary only, with no DTD, external entities or resource loading.
- **CMX 3600 EDL** writes straight `V` and `A` cuts on reel `AX`, with clip names, digest/lane comments and marker records. All cut boundaries must be frame-aligned. Supported rates are 24, 25, 30, 50, 60, 24000/1001 and 30000/1001. At 30000/1001 the default is drop-frame (`00:00:59;29` → `00:01:00;02`); pass `{ dropFrame: false }` as the third argument for non-drop. Other rates use non-drop only. Retimes, curves, more than 999 events and 24-hour wrap are refused. Caption references are comments, not picture cuts.

These are strict **round-trip profiles**, not general project readers. Native cut fields determine the imported edit. Preserve the `mayotray` metadata and comments: they carry information an editor cannot infer, including revision context, immutable asset metadata, unused assets, and markers outside a selected source interval. OTIO and FCPXML retain animation curves and offsets as metadata, not native editor effects. Caption references are disabled OTIO video tracks or FCPXML clips; export cue text separately. Other tools may discard metadata or flatten lanes. Unsupported constructs, unpinned media, inconsistent spans and inputs over 8 MiB throw instead of silently dropping data.

Keep the original render profile for recompilation. Media references are `sha256:` identifiers, **not paths**; relinking and verifying the bytes are host responsibilities. Validate imported state with `video.validate({ state })` before use. Neither the embedded transaction number nor an interchange file authenticates history: persist native edits and snapshots through Brain.

## History, tools and native use

`createDurableVideo({ wasm: compileBuild(bytes), store })` accepts `compileBuild` from `@mayotray/host` and forwards strict options such as `requireBuild: true`, `archive` and `resolveKit` in `store`. Use `slice` and detached `reexecute` with trusted pins. Historical `mapTime` and `sampleCurve` take `tx` alongside the tick `at`; `compile` and `affectedRanges` use `at` for the revision. The kit exposes `toRows`, `fromRows` and `validateDiff`.

`@mayotray/video/tools.json` describes inspect, audit, trace, impact, preview and compile. The CLI accepts `--kind video`, `--target` queries for trace/impact, and a profile via `--query` on audit/preview. History uses the shared log, diff, replay, verify and lineage commands.

From your Blood 0.0.28 project, run:

```sh
blood pkg add --path blood/mayotray_video --name mayotray.video github:mayotray/mayotray@v0.0.28-rev.1
```

## Trust Boundary

The engine checks declared metadata, timeline invariants and arithmetic; it cannot verify media bytes, stream layout, codecs or permissions. The host must hash the actual media, validate its metadata, authorize access, persist history and retain trusted pins. Execute renderers in a bounded environment and include renderer builds and encoding options in any encoded-file cache. A plan key identifies the recipe, not the rendered bytes.
