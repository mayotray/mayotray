import { EngineError } from "@mayotray/host";
import { createSlides } from "@mayotray/slides";
import { loadSlidesWasm } from "@mayotray/slides/node";
import { createPptxCodec, PptxError, summarizeLosses } from "@mayotray/slides/pptx";
import { loadSlidesPptxWasm } from "@mayotray/slides/pptx/node";
import { expect, it } from "vitest";
import { cover, ctx } from "./publication.js";

const codec = createPptxCodec({ wasm: new WebAssembly.Module(loadSlidesPptxWasm()) });
const slides = createSlides({ wasm: loadSlidesWasm() });
const empty = slides.init({ ctx }).state;
const author = (layoutId = "") => slides.apply({
  state: empty, ctx, baseTx: empty.tx,
  edits: [{ op: "setDeck", deck: { title: "Review" }, slides: [{ ...cover, layoutId }] }],
}).state;

it("imports the exported bytes from a typed subview or raw ArrayBuffer", () => {
  expect(codec.info()).toMatchObject({ abi: 1, kit: "mayotray.slides.pptx", schema: 1 });
  expect(() => createPptxCodec({ wasm: loadSlidesWasm() })).toThrow(EngineError);
  const state = author();
  const { bytes, losses } = codec.export(state);
  expect(losses).toEqual([]);
  expect(codec.export(state, { partial: false }).bytes).toEqual(bytes);
  expect([...bytes.slice(0, 4)]).toEqual([80, 75, 3, 4]);
  const padded = new Uint8Array(bytes.length + 8);
  padded.set(bytes, 3);
  const imported = codec.import(padded.subarray(3, 3 + bytes.length));
  expect(codec.import(bytes.buffer)).toEqual(imported);
  expect(imported.losses).toEqual([]);
  expect(imported.snapshot.slides[0]?.notes).toBe(cover.notes);
  expect(slides.renderDeckSvg({ state: imported.snapshot })[0]).toContain("Quarterly review");
});

it("requires explicit partial mode and reports each missing layout", () => {
  const state = author("unknown");
  for (const options of [undefined, {}, { partial: false }]) {
    expect(() => codec.export(state, options)).toThrow(new PptxError("Unsupported"));
  }
  const result = codec.export(state, { partial: true });
  expect(result.losses).toContainEqual({ code: "MissingLayout", location: cover.id, detail: expect.any(String) });
  expect(codec.summarizeLosses(result.losses)).toMatchObject({ categories: { templates: 1 }, byCode: { MissingLayout: 1 } });
  expect(codec.export(state, { partial: true })).toEqual(result);
});

it("summarizes losses by category without losing the per-location evidence", () => {
  const losses = ["TableStyle", "TableMerge", "MasterArtwork", "UnsupportedRelationship", "Artwork", "Artwork",
    "TextBoxPaint", "UnsupportedMarkup", "NewCode"].map((code, i) => ({ code, location: `part#${i}`, detail: "detail" }));
  const before = structuredClone(losses);
  expect(summarizeLosses(losses)).toEqual({
    total: 9, categories: { package: 1, tables: 2, templates: 1, content: 2, formatting: 1, markup: 2 },
    byCode: { TableStyle: 1, TableMerge: 1, MasterArtwork: 1, UnsupportedRelationship: 1, Artwork: 2,
      TextBoxPaint: 1, UnsupportedMarkup: 1, NewCode: 1 },
  });
  expect(losses).toEqual(before);
});

it("never interprets malformed options, oversized inputs or a truncated archive as partial success", () => {
  for (const options of [{ partial: "true" }, { partial: true, other: true }, null]) {
    expect(() => codec.export(author(), options as never)).toThrow(new PptxError("InvalidRequest"));
  }
  for (const partial of [false, true]) {
    expect(() => codec.import(Uint8Array.of(80, 75, 3, 4), { partial })).toThrow(new PptxError("InvalidZip"));
    expect(() => codec.import(new Uint8Array(6 * 1024 * 1024), { partial })).toThrow(new PptxError("LimitExceeded"));
  }
});
