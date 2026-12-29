import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createDurableVideo, renderCacheKey } from "@mayotray/video";
import { loadVideoWasm } from "@mayotray/video/node";
import { expect, it } from "vitest";
import { durableFixtures } from "./durable-fixtures.mjs";

it("replays a pinned video edit and invalidates only the moved segment of a shared asset", async () => {
  const sourceDoc = "timeline";
  const storage = new MemoryStorage();
  const live = createDurableVideo({ wasm: compileBuild(loadVideoWasm()), store: {
    storage, doc: sourceDoc, actor: "editor", requireBuild: true, authorize: () => true,
    brain: createBrain({ wasm: loadBrainWasm() }),
    sampleContext: () => ({ clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" }),
  } });
  const profile = { fps: { num: 24000, den: 1001 }, sampleRate: 48000, rounding: "nearest" };
  const plan = state => live.kit.compile({ state, profile });
  const edits = durableFixtures.video.edits();
  const clip = edits.find(edit => edit.op === "placeClip").clip;
  await live.create({ requestId: "create" });
  await live.apply({ requestId: "seed", baseTx: "0", edits: [
    ...edits, { op: "placeClip", clip: { ...clip, id: "audio", track: "audio" } },
  ] });
  const start = await live.pin();
  const original = plan((await live.snapshot()).state);
  await live.apply({ requestId: "move", baseTx: start.tx, edits: [
    { op: "move", id: "intro", start: 35_280_000, lane: 0 },
  ] });
  const end = await live.pin();
  const before = storage.exportBytes();
  const { state, revision } = await live.reexecute(await live.slice(start.tx), { start, end });
  expect(storage.exportBytes()).toEqual(before);
  expect(revision).toEqual(await live.head());
  const replayed = plan(state);
  expect(replayed).toEqual(plan((await live.snapshot()).state));
  expect(replayed.segments.map(segment => segment.clip.id)).toEqual(["intro", "audio"]);
  expect(replayed.segments[1]).toEqual(original.segments[1]);
  expect(await renderCacheKey(replayed)).not.toEqual(await renderCacheKey(original));

  const { changes: [{ diff }] } = await live.changesSince({ tx: start.tx });
  const selector = (kind, key) => ({ element: { named: { namespace: `mayotray.video.${kind}`, key } } });
  expect(diff.changedInputs).toEqual([selector("clip", "intro")]);
  expect(diff.recomputedDependents).toEqual([selector("segment", "intro")]);
  const link = createLink({ wasm: loadLinkWasm() });
  const bindings = ["intro", "audio"].map(id => ({
    id, enabled: true, mode: "push", transform: "",
    source: { doc: sourceDoc, ...selector("segment", id) },
    target: { doc: "preview", element: { named: { namespace: "segment", key: id } } },
  }));
  const { deliveries } = link.plan({ state: link.add(link.init(), bindings), sourceDoc, sourceRev: revision,
    changes: [...diff.changedInputs, ...diff.recomputedDependents] });
  expect(deliveries.map(delivery => delivery.link.id)).toEqual(["intro"]);
});
