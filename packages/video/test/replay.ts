import { canonical, compileBuild, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { createDurableVideo, createVideo, renderCacheKey, TICKS_PER_SECOND as second } from "@mayotray/video";
import { lowerFFmpeg } from "@mayotray/video/ffmpeg";
import { exportEdl, importEdl } from "@mayotray/video/edl";
import { exportFcpxml, importFcpxml } from "@mayotray/video/fcpxml";
import { exportOtio, importOtio } from "@mayotray/video/otio";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const digest = `sha256:${"a".repeat(64)}`;
const rate = { num: 1, den: 1 };
const geometry = { width: 640, height: 360, rotation: 0, mirrorX: false, mirrorY: false, sar: rate } as const;
const profile = { fps: { num: 24_000, den: 1001 }, sampleRate: 48_000, rounding: "nearest" } as const;

export async function replay(bytes: Uint8Array<ArrayBuffer>, brainWasm: WebAssembly.Module): Promise<string> {
  const wasm = compileBuild(bytes);
  const brain = createWasmBrainPort(brainWasm);
  const open = (storage: MemoryStorage) => createDurableVideo({
    wasm, store: {
      storage, brain, doc: "edit", actor: "editor", authorize: () => true, sampleContext: () => ctx, sampleRecordedAtMs: () => ctx.clockMs, requireBuild: true,
    },
  });
  const storage = new MemoryStorage();
  const live = open(storage);
  await live.create({ requestId: "init" });
  const start = await live.pin();
  await live.apply({
    requestId: "seed", baseTx: "0", edits: [
      { op: "addAsset", asset: { digest, duration: 3 * second, geometry } },
      { op: "placeClip", clip: {
        id: "main", digest, track: "video", lane: 0, start: 0, sourceIn: second, sourceOut: 3 * second, rate,
      } },
    ],
  });
  await live.apply({
    requestId: "cut", baseTx: "1", edits: [{ op: "split", id: "main", rightId: "tail", at: second + 401 }],
  });
  const end = await live.pin();
  const stored = storage.exportBytes();
  const cold = open(MemoryStorage.importBytes(stored));
  const slice = await cold.slice("0", end.tx, end);
  const restored = await open(new MemoryStorage()).reexecute(slice, { start, end });
  const { state, revision } = await cold.snapshot();
  const plan = await cold.compile({ profile });
  const original = await cold.compile({ profile, at: "1" });
  if (restored.grade !== "re-execute" || canonical(restored.state) !== canonical(state) ||
      plan.segments.length !== 2 || original.segments.length !== 1 ||
      plan.segments[1]?.end.sample.rounded !== 96_000 || canonical(plan) !== canonical(await live.compile({ profile }))) {
    throw new Error("Timeline replay diverged");
  }
  const video = createVideo({ wasm: bytes });
  const aligned = (await cold.snapshot({ at: "1" })).state;
  const otio = exportOtio(state, profile);
  const fcpxml = exportFcpxml(state, profile);
  const edl = exportEdl(aligned);
  if (canonical(importOtio(otio)) !== canonical(state) || canonical(importFcpxml(fcpxml)) !== canonical(state) ||
      canonical(importEdl(edl)) !== canonical(aligned)) throw new Error("Interchange diverged");
  const retimed = video.apply({ state, baseTx: state.tx, ctx, edits: (["audio", "caption"] as const).map(track => ({
    op: "placeClip", clip: {
      id: track, digest, track, lane: 0, start: 0, sourceIn: 0, sourceOut: 3 * second, rate: { num: 3, den: 2 },
    },
  })) });
  const captioned = lowerFFmpeg(video.compile({ state: retimed.state, profile }), {
    captions: { format: "webvtt", textById: { caption: "Café & tea" } },
  });
  if (captioned.captions?.[0]?.text !== "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nCafé &amp; tea\n\n" ||
      !captioned.filterComplex.includes("atempo=1.5,")) throw new Error("Retimed render diverged");
  await live.apply({ requestId: "animate", baseTx: end.tx, edits: [
    { op: "setKeyframes", id: "main", curves: [{ property: "opacity", points: [
      { at: 0, value: 0, interpolation: "easeIn" }, { at: second, value: 1_000_000, interpolation: "step" },
    ] }] },
  ] });
  const animated = await live.pin();
  await live.apply({ requestId: "clear", baseTx: animated.tx, edits: [{ op: "setKeyframes", id: "main", curves: [] }] });
  const sample = await live.prepareCurve({ tx: animated.tx, id: "main", property: "opacity" });
  if (sample(second / 2).value !== 250_000) throw new Error("Historical sampling diverged");
  return canonical({
    revision, plan, original, graph: lowerFFmpeg(plan), captioned, sample: sample(second / 3), cacheKey: await renderCacheKey(plan),
    restored, stored: new TextDecoder().decode(stored), otio, fcpxml, edl,
  });
}
