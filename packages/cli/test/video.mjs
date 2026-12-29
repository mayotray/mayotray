import assert from "node:assert/strict";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { canonical, compileBuild, MemoryStorage, UseLog } from "@mayotray/host";
import { createDurableVideo } from "@mayotray/video";
import { loadVideoWasm } from "@mayotray/video/node";

export async function video(run, save) {
  const host = createDurableVideo({ wasm: compileBuild(loadVideoWasm()), store: {
    brain: createBrain({ wasm: loadBrainWasm() }), storage: new MemoryStorage(), doc: "timeline", actor: "cli",
    requireBuild: true, authorize: () => true,
    sampleContext: () => ({ clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" }),
  } });
  const digest = `sha256:${"a".repeat(64)}`;
  const geometry = { width: 1920, height: 1080, sar: { num: 1, den: 1 }, rotation: 90, mirrorX: true, mirrorY: false };
  const clip = { id: "intro", digest, sourceIn: 30, sourceOut: 330, start: 10,
    rate: { num: 3, den: 2 }, track: "video", lane: 0 };
  await host.create({ requestId: "create" });
  await host.apply({ requestId: "seed", baseTx: "0", edits: [
    { op: "addAsset", asset: { digest, duration: 35_280_000, geometry } },
    { op: "placeClip", clip },
    { op: "addMarker", marker: { id: "cue", lock: "timeline", digest: "", at: 110, label: "Cut" } },
  ] });
  const { state } = await host.snapshot();
  const start = await host.pin();
  const file = save("timeline.json", state);
  const inspected = run(["inspect", file, "--kind", "video", "--skip", "1", "--limit", "1"], "");
  assert.equal(inspected.digest, start.stateDigest);
  assert.deepEqual(inspected.counts, { assets: 1, clips: 1, markers: 1, total: 3 });
  assert.deepEqual(inspected.items, [{ kind: "clip", ...clip }]);
  assert.equal(inspected.omitted, 2);
  const profile = { fps: { num: 24000, den: 1001 }, sampleRate: 48000, rounding: "nearest" };
  const flags = ["--query", canonical(profile)];
  assert.deepEqual(run(["audit", "-", ...flags], state).items, host.kit.compile({ state, profile }).segments);
  run(["audit", "-"], { ...state, assets: [] }, 2);
  const trace = { id: "intro", from: "timeline", at: 11 };
  const target = ["--target", canonical(trace)];
  assert.deepEqual(run(["trace", "-", ...target], state).items, [{ ...trace, time: { num: "63", den: "2" } }]);
  run(["trace", "-", "--target", canonical({ ...trace, at: 210 })], state, 2);
  run(["trace", "-", "--target", canonical({ ...trace, state })], state, 1);
  const impact = ["--target", canonical({ digest, sourceIn: 31, sourceOut: 331 })];
  assert.deepEqual(run(["impact", "-", ...impact], state).items,
    [{ id: "intro", start: { num: "32", den: "3" }, end: { num: "210", den: "1" } }]);
  const edit = { op: "split", id: "intro", rightId: "outro", at: 110 };
  assert.equal(run(["preview", file, "--set", canonical({ ...edit, at: 11 })], "", 2).summary, "InexactCut");
  const report = run(["preview", file, "--set", canonical(edit), ...flags], "");
  assert.equal(report.digest, start.stateDigest);
  const receipt = await host.apply({ requestId: "cut", baseTx: "1", edits: [edit] });
  const end = await host.pin();
  assert.deepEqual(report.diff, JSON.parse(receipt).value.changes);
  assert.equal(report.audit.digest, end.stateDigest);
  const plan = host.kit.compile({ state: (await host.snapshot()).state, profile });
  assert.deepEqual(report.audit.items, plan.segments);
  assert.equal(plan.segments.length, 2);
  const slice = await host.slice(start.tx);
  const pins = ["--pins", save("pins.json", { start, end })];
  assert.deepEqual(run(["log", "-", ...pins], slice).items.map(item => item.header.tx), ["1", "2"]);
  assert.deepEqual(run(["diff", "-", "1..2", ...pins], slice).items, slice.tail[0].patch);
  assert.equal(run(["replay", "-", ...pins], slice).items[0].grade, "re-execute");
  assert.equal(run(["replay", "-", "--restore", ...pins], slice).items[0].grade, "restore");
  assert.equal(run(["verify", "-", ...pins], slice).digest, end.stateDigest);
  assert.deepEqual(run(["preview", "-", "--at", "1", ...pins, "--set", canonical(edit), ...flags], slice), report);
  assert.equal(run(["impact", "-", "--at", "2", ...pins, ...impact], slice).counts.total, 2);
  const published = await new UseLog().publish({ report: "timeline", inputPins: [end] },
    () => ({ output: plan, builds: [end.buildDigest], checks: {} }));
  const lineage = run(["lineage", "-", "--target", published.id], { uses: [published] });
  assert.deepEqual(lineage.items.find(item => item.kind === "input").pin, end);
}
