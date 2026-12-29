import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { canonical, compileBuild, MemoryStorage } from "@mayotray/host";
import { createDurableSlides, createSlides, EMU_PER_POINT, isLayoutOverflow, SlidesError } from "@mayotray/slides";
import type { Edit, SlideInput, SlotEdit, Snapshot } from "@mayotray/slides";
import { loadSlidesWasm } from "@mayotray/slides/node";
import { createPptxCodec } from "@mayotray/slides/pptx";
import { loadSlidesPptxWasm } from "@mayotray/slides/pptx/node";
import { expect, it } from "vitest";
import { ctx } from "./publication.js";

const pt = EMU_PER_POINT;
const wasm = compileBuild(loadSlidesWasm());
const client = createSlides({ wasm });
const codec = createPptxCodec({ wasm: loadSlidesPptxWasm() });
const empty = client.init({ ctx }).state;
const text = (value: string) => ({
  kind: "text_box", textAlign: "left", runs: [{ text: value, size: String(10 * pt) }],
} as const);
const slide: SlideInput = {
  id: "review",
  flow: { bounds: { x: 1, y: 1, width: 83 * pt + 1, height: 100 * pt }, columns: 2, gapEmu: 1 },
  elements: [
    { id: "heading", slot: { id: "title" }, content: text("One") },
    { id: "sidebar", slot: { id: "aside", column: 1 }, content: text("Two") },
    { id: "paragraph", slot: { id: "body" }, content: text("Three") },
    { id: "fixed", bounds: { x: 90 * pt, y: 1, width: 20 * pt, height: 20 * pt }, content: text("Tag") },
  ],
};
const author: Edit = { op: "setSlide", slide };
const edit = (value: string): SlotEdit => ({ op: "setSlot", slideId: "review", slotId: "title", content: text(value) });
const apply = (state: Snapshot, ...edits: Edit[]) => client.apply({ state, ctx, baseTx: state.tx, edits });

it("previews the exact candidate and displaced neighbor, with byte-identical detached undo", () => {
  const first = apply(empty, author);
  const before = first.state;
  const snapshot = canonical(before);
  const { bytes } = codec.export(before);
  const edits = [edit("Intermediate value"), edit("One two three")];
  const preview = client.preview({ state: before, ctx, edits });
  expect(canonical(before)).toBe(snapshot);
  const change = client.apply({ state: before, ctx, baseTx: before.tx, edits });
  expect(preview).toEqual({ ...change, audit: [] });
  const { state, diff, inverseEdits } = change;
  expect(client.diffRevisions({ before, after: state })).toEqual(diff);
  expect(diff.elements).toEqual(["heading", "paragraph"]);
  expect(diff.changedInputs.map(c => c.element.named.key)).toEqual(["element/heading"]);
  expect(diff.recomputedDependents.map(c => c.element.named.key)).toEqual(["element/paragraph", "slide/review"]);
  const original = before.slides[0]!.elements;
  const elements = state.slides[0]!.elements;
  expect(diff.slotChanges).toEqual([
    { slideId: "review", slotId: "title", authored: true, before: original[0]!.bounds, after: elements[0]!.bounds },
    { slideId: "review", slotId: "body", authored: false, before: original[2]!.bounds, after: elements[2]!.bounds },
  ]);
  expect(elements[1]).toEqual(original[1]);
  expect(elements[3]).toEqual(original[3]);
  expect(elements[0]!.bounds).toEqual({ x: pt, y: pt, width: 40 * pt, height: 36 * pt });
  expect(elements[1]!.bounds).toEqual({ x: 42 * pt, y: pt, width: 41 * pt, height: 12 * pt });
  expect(elements[2]!.bounds.y).toBe(38 * pt);
  expect(client.renderSlideSvg({ state, slideId: "review" }).match(/<text /g)).toHaveLength(6);
  expect(codec.import(codec.export(state).bytes)).toEqual({ snapshot: state, losses: [] });
  expect(inverseEdits).toEqual([{ ...edit("One"), content: original[0]!.content }]);
  const restored = client.undo({ state, inverseEdits }).state;
  expect(canonical(restored)).toBe(snapshot);
  expect(codec.export(restored).bytes).toEqual(bytes);
  expect(apply(state, ...inverseEdits).state).toEqual({ ...before, tx: "3" });
  expect(client.undo({ state: before, inverseEdits: first.inverseEdits! }).state).toEqual(empty);
});

it("addresses slots independently of element ID, z-order, and same-name slots on other slides", () => {
  const second: SlideInput = {
    ...slide, id: "other",
    elements: [...slide.elements!].reverse().map(item => ({ ...item, id: `other-${item.id}` })),
  };
  const { state } = apply(empty, author, { op: "setSlide", slide: second });
  const preview = client.preview({ state, ctx, edits: [{ ...edit("Five"), slideId: "other" }] });
  expect(preview.diff.elements).toEqual(["other-heading"]);
  expect(preview.state.slides[0]).toEqual(state.slides[0]);
  expect(preview.diff.slotChanges).toMatchObject([{ slideId: "other", slotId: "title", authored: true }]);
  expect(client.undo({ state: preview.state, inverseEdits: preview.inverseEdits }).state).toEqual(state);
});

it("gives the same exact height or unbroken width refusal without changing the input", () => {
  const { state } = apply(empty, author);
  const prior = canonical(state);
  for (const [value, slotId, axis, neededEmu, availableEmu] of [
    ["a\nb\nc\nd\ne\nf\ng\nh", "body", "height", 12 * pt, 2 * pt],
    ["a\nb\nc\nd\ne\nf\ng\nh\ni\n" + "a".repeat(100) + ".txt", "title", "width", 104 * 6 * pt, 40 * pt],
  ] as const) {
    const edits = [edit("Fits"), edit(value)];
    const failure = expect.objectContaining({
      code: "LayoutOverflow",
      details: { slideId: "review", slotId, axis, neededEmu, availableEmu, deficitEmu: neededEmu - availableEmu },
    });
    expect(() => client.preview({ state, ctx, edits })).toThrow(failure);
    expect(() => apply(state, ...edits)).toThrow(failure);
    try {
      apply(state, ...edits);
      throw new Error("Expected overflow");
    } catch (error) {
      if (!isLayoutOverflow(error)) throw error;
      expect(error.details.deficitEmu).toBe(error.details.neededEmu - error.details.availableEmu);
    }
    expect(canonical(state)).toBe(prior);
  }
});

it("checks leading ink, combining marks across runs and rounding-only collisions", () => {
  const bounds = { x: 0, y: 2 * pt, width: 12 * pt, height: 12 * pt };
  const fit: SlideInput = {
    id: "review", flow: { bounds },
    elements: [{ id: "text", slot: { id: "title" }, content: text("AB") }],
  };
  const { state } = apply(empty, { op: "setSlide", slide: fit });
  const accent = { ...edit(""), content: { ...text(""), runs: [{ text: "A", size: "127000" }, { text: "\u0301B", size: "127000" }] } };
  expect(apply(state, accent).state.slides[0]!.elements[0]!.bounds).toEqual(bounds);
  expect(() => apply(state, edit("jB"))).toThrow(expect.objectContaining({
    code: "LayoutOverflow", details: { slideId: "review", slotId: "title", axis: "width",
      neededEmu: 168275, availableEmu: 152400, deficitEmu: 15875 },
  }));
  const obstacle = { id: "badge", bounds: { ...bounds, y: pt / 2, height: 3 * pt / 2 }, content: text("") };
  expect(() => apply(state, { op: "setSlide", slide: { ...fit, elements: [...fit.elements!, obstacle] } })).toThrow("LayoutOverflow");
  const forged = structuredClone(state);
  forged.slides[0]!.elements[0]!.bounds.y++;
  expect(() => client.validate({ state: forged })).toThrow(SlidesError);
});

it("preserves stable slot metadata in sparse history and writes nothing on refusal", async () => {
  const storage = new MemoryStorage();
  const open = () => createDurableSlides({ wasm, store: {
    doc: "review", actor: "author", requireBuild: true, storage, brain: createBrain({ wasm: loadBrainWasm() }),
    sampleContext: () => ctx, authorize: () => true,
  } });
  const deck = open();
  await deck.create({ requestId: "init" });
  const start = await deck.pin();
  await deck.apply({ requestId: "author", baseTx: "0", edits: [author] });
  const saved = storage.exportBytes();
  await expect(deck.apply({ requestId: "over", baseTx: "1", edits: [edit("a".repeat(200))] }))
    .rejects.toMatchObject({ code: "LayoutOverflow" });
  expect(storage.exportBytes()).toEqual(saved);
  const edits = [edit("One two three")];
  const candidate = await deck.preview({ ctx, edits });
  await deck.apply({ requestId: "grow", baseTx: "1", edits });
  expect((await open().snapshot()).state).toEqual(candidate.state);
  const [entry] = await storage.range("review", "1", "2");
  expect(entry!.patch.map(row => row.relation)).toEqual(["element", "element", "meta"]);
  const end = await deck.pin();
  const slice = await deck.slice("0", end.tx, end);
  expect(await open().reexecute(slice, { start, end })).toMatchObject({ grade: "re-execute", state: candidate.state });
});
