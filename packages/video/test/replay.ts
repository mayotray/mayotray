import { canonical, compileBuild, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { createDurableVideo, renderCacheKey, TICKS_PER_SECOND as second } from "@mayotray/video";
import { lowerFFmpeg } from "@mayotray/video/ffmpeg";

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
      storage, brain, doc: "edit", actor: "editor", authorize: () => true, sampleContext: () => ctx, requireBuild: true,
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
  return canonical({
    revision, plan, original, graph: lowerFFmpeg(plan), cacheKey: await renderCacheKey(plan),
    restored, stored: new TextDecoder().decode(stored),
  });
}
