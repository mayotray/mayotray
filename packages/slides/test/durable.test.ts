import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { compileBuild, MemoryStorage, restoreSlice } from "@mayotray/host";
import type { SealedSlice } from "@mayotray/host";
import { loadLinkWasm } from "@mayotray/link/node";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createDurableSlides } from "@mayotray/slides";
import type { Snapshot } from "@mayotray/slides";
import { loadSlidesWasm } from "@mayotray/slides/node";
import { loadSlidesPptxWasm } from "@mayotray/slides/pptx/node";
import { expect, it } from "vitest";
import { cover, ctx, runPublication } from "./publication.js";

const bytes = loadSlidesWasm();
const wasm = compileBuild(bytes);
const sheet = loadSheetWasm("tier0_calc");
const brain = createBrain({ wasm: loadBrainWasm() });

it("publishes a settled Sheet → Link → Slides cut, blocks a broken formula and replays detached", async () => {
  const result = await runPublication({ slides: bytes, pptx: loadSlidesPptxWasm(), sheet, link: loadLinkWasm() });
  expect(result).toContain('"errorCode":"#DIV/0!"');
}, 30_000);

it("cold-reloads ordered slide and element rows, records sparse patches and respects history floors", async () => {
  const records = new Map<string, SealedSlice<Snapshot>>();
  const archive = {
    async put(key: string, record: SealedSlice<Snapshot>) { records.set(key, record); },
    async get(key: string) { return records.get(key) ?? null; },
  };
  let storage = new MemoryStorage();
  const options = (doc: string) => ({
    doc, actor: "reviewer", brain, storage, requireBuild: true, archive, authorize: () => true, sampleContext: () => ctx,
  });
  const open = (doc = "review") => createDurableSlides({ wasm, store: options(doc) });
  const opaque = createDurableSlides({ wasm: new WebAssembly.Module(bytes), store: options("review") });
  await expect(opaque.create({ requestId: "opaque" })).rejects.toMatchObject({ code: "BuildUnavailable" });
  const deck = open();
  await deck.create({ requestId: "init" });
  const start = await deck.pin();
  const badge = {
    id: "badge", bounds: { x: 0, y: 0, width: 127000, height: 127000 },
    content: { kind: "shape", shape: "round_rect", paint: {} },
  } as const;
  const first = { ...cover, elements: [...cover.elements!, badge] };
  await deck.apply({
    requestId: "author", baseTx: "0", edits: [{ op: "setDeck", deck: {}, slides: [first, { id: "appendix" }] }],
  });
  const published = await deck.snapshot();
  const moved = { ...badge, bounds: { ...badge.bounds, x: 12700 } };
  const edits = [{ op: "setSlide", slide: { ...first, elements: [...cover.elements!, moved] } }] as const;
  const preview = await deck.preview({ at: "1", ctx, edits });
  expect(await deck.snapshot()).toEqual(published);
  await deck.apply({ requestId: "move", baseTx: "1", edits: [...edits] });
  const [entry] = await storage.range("review", "1", "2");
  expect(entry?.patch.map(row => row.relation)).toEqual(["element", "meta"]);
  storage = MemoryStorage.importBytes(storage.exportBytes());
  const cold = open();
  expect(await cold.snapshot({ at: "1" })).toEqual(published);
  expect(await cold.diffRevisions({ before: "1", after: "2" })).toEqual(preview.diff);
  expect(await cold.audit()).toEqual(preview.audit);
  expect(await cold.renderSlideSvg({ at: "1", slideId: cover.id })).not.toBe(await cold.renderSlideSvg({ slideId: cover.id }));
  await cold.fork({ requestId: "copy", target: "other", at: "1" });
  expect((await open("other").snapshot()).state).toEqual({ ...published.state, tx: "0" });
  await cold.revertTo({ requestId: "revert", baseTx: "2", tx: "1" });
  expect((await cold.snapshot()).state).toEqual({ ...published.state, tx: "3" });
  const end = await cold.pin();
  const slice = await cold.slice("0", end.tx, end);
  const bounds = { start, end };
  expect(await restoreSlice(slice, bounds, cold.kit)).toEqual({ grade: "restore", ...await cold.snapshot() });
  const resolved: string[] = [];
  const detached = createDurableSlides({
    wasm, store: {
      ...options("review"), storage: new MemoryStorage(), authorize: () => false,
      resolveKit(digest) { resolved.push(digest); return cold.kit; },
    },
  });
  expect(await detached.reexecute(slice, bounds)).toEqual({ grade: "re-execute", ...await cold.snapshot() });
  expect(new Set(resolved)).toEqual(new Set([end.buildDigest]));
  await expect(cold.compact("2")).rejects.toMatchObject({ code: "NotSealed" });
  const seal = await cold.seal("2");
  expect(records.get(seal.key)?.builds[end.buildDigest]).toEqual(new Uint8Array(bytes));
  await cold.compact("2");
  await expect(cold.snapshot({ at: "1" })).rejects.toMatchObject({ code: "BelowFloor" });
  expect(await detached.reexecute(slice, bounds)).toEqual({ grade: "re-execute", ...await cold.snapshot() });
});
