import { EngineError } from "@mayotray/host";
import { createSlides, EMU_PER_INCH, SlidesError } from "@mayotray/slides";
import type { Edit, Scalar, SlideInput, Snapshot } from "@mayotray/slides";
import { loadSlidesWasm } from "@mayotray/slides/node";
import { loadSlidesPptxWasm } from "@mayotray/slides/pptx/node";
import { expect, it } from "vitest";
import { cover, ctx } from "./publication.js";

const wasm = new WebAssembly.Module(loadSlidesWasm());
const client = createSlides({ wasm });
const empty = client.init({ ctx }).state;
const bounds = { x: 0, y: 0, width: EMU_PER_INCH * 5, height: EMU_PER_INCH };
const set = (...slides: SlideInput[]): Edit => ({ op: "setDeck", deck: { title: "Review" }, slides });
const apply = (state: Snapshot, ...edits: Edit[]) => client.apply({ state, ctx, baseTx: state.tx, edits });

it("checks discovery and wire framing before accepting an engine or mutation", () => {
  expect(client.info()).toMatchObject({ abi: 1, kit: "mayotray.slides", schema: 1 });
  expect(() => createSlides({ wasm: loadSlidesPptxWasm() })).toThrow(EngineError);
  expect(() => client.audit({ state: empty, op: "info" } as never)).toThrow(SlidesError);
  expect(() => apply(empty, set({ id: "a", elements: [{
    id: "box", bounds: { ...bounds, x: 0.5 }, content: { kind: "shape", paint: {}, shape: "ellipse" },
  }] }))).toThrow("InvalidRequest");
  expect(empty.deck).toMatchObject({ width: 12192000, height: 6858000, theme: [], masters: [], layouts: [] });
  const before = { ...empty, tx: "9007199254740992" };
  const { state, diff } = apply(before, set(cover));
  expect(client.validate({ state })).toEqual({ tx: "9007199254740993" });
  expect(client.diffRevisions({ before, after: state })).toEqual(diff);
  expect(client.fork({ state }).state).toEqual({ ...state, tx: "0" });
  expect(client.transition({ state, ctx, baseTx: state.tx, target: empty }).state).toEqual({ ...empty, tx: "9007199254740994" });
  expect(() => client.apply({ state, baseTx: "1", ctx, edits: [set(cover)] })).toThrow(expect.objectContaining({
    code: "Conflict", details: { headTx: state.tx },
  }));
});

it("resolves theme, master and placeholder dependencies, and previews without changing a snapshot", () => {
  const edit: Edit = {
    op: "setDeck",
    deck: {
      width: 9144000, height: 6858000,
      theme: [{ key: "ink", kind: "color", value: "#253e84" }],
      masters: [{ id: "paper", name: "Paper", background: "#fffaf0" }],
      layouts: [{ id: "intro", masterId: "paper", name: "Intro", placeholders: [{ id: "top", bounds }] }],
    },
    slides: [
      { id: "opening", layoutId: "intro", elements: [{
        id: "title", placeholder: "top", bounds: { ...bounds, x: -100 },
        content: { kind: "text_box", textAlign: "left", runs: [{ text: "R&D <2026>", color: "@ink" }] },
      }] },
      { id: "hidden", hidden: true },
    ],
  };
  const preview = client.preview({ state: empty, ctx, edits: [edit] });
  expect(empty).toEqual(client.init({ ctx }).state);
  const { state, diff } = apply(empty, edit);
  expect(preview).toEqual({ diff, audit: [] });
  expect(client.inspect({ state })).toMatchObject({ tx: "1", width: 9144000, slides: 2, elements: 1, theme: 1, masters: 1, layouts: 1 });
  const svg = client.renderSlideSvg({ state, slideId: "opening" });
  expect(svg).toContain("#fffaf0");
  expect(svg).toContain("#253e84");
  expect(svg).toContain("R&amp;D &lt;2026&gt;");
  expect(client.renderDeckSvg({ state })).toEqual([svg, client.renderSlideSvg({ state, slideId: "hidden" })]);
  expect(client.trace({ state, target: "element/title" }).selectors).toEqual(expect.arrayContaining(["theme/ink", "layout/intro"]));
  expect(client.impact({ state, target: "theme/ink" }).selectors).toContain("element/title");
});

it("audits duplicate draft identifiers without accepting them as a valid snapshot", () => {
  const { state } = apply(empty, set(cover));
  const draft = { state: { ...state, slides: [...state.slides, ...state.slides] } };
  expect(client.audit(draft)).toContainEqual(expect.objectContaining({ code: "duplicate_id" }));
  expect(() => client.validate(draft)).toThrow(SlidesError);
  expect(() => apply(empty, set(cover, cover))).toThrow(SlidesError);
});

it("distinguishes authoring defaults from missing fields in a snapshot", () => {
  const partial = { state: { ...empty, slides: [{ id: "a" }] } } as never;
  expect(() => client.inspect(partial)).toThrow(SlidesError);
  expect(() => client.validate(partial)).toThrow(SlidesError);
  const { state } = apply(empty, set({ id: "a" }));
  expect(client.inspect({ state })).toMatchObject({ slides: 1, elements: 0 });
});

it("keeps typed cells, chart decimals and error tags lossless", () => {
  const cells: Scalar[] = [
    { kind: "blank" }, { kind: "bool", value: false }, { kind: "text", value: "#REF!" },
    { kind: "i64Decimal", value: "-9223372036854775808" }, { kind: "floatBits", value: "8000000000000000" },
    { kind: "errorCode", value: "#REF!" },
  ];
  const values = ["9007199254740993", "2.125"];
  const { state } = apply(empty, set({ id: "detail", elements: [
    { id: "cells", bounds, content: { kind: "table", rows: [cells] } },
    { id: "totals", bounds: { ...bounds, y: bounds.height }, content: {
      kind: "chart_spec", plot: "bar", series: [{ name: "Total", values }],
    } },
  ] }));
  expect(state.slides[0]?.elements.map(item => item.content)).toEqual([
    { kind: "table", rows: [cells] }, { kind: "chart_spec", plot: "bar", series: [{ name: "Total", values }] },
  ]);
  expect(client.audit({ state })).toContainEqual(expect.objectContaining({ code: "table_error" }));
  expect(() => client.renderDeckSvg({ state })).toThrow("ErrorValueBlocked");
});

it("invalidates the consuming element on a same-value resync but leaves identical SVG", () => {
  const bind = (tx: string): Edit => ({
    op: "bind", slot: {
      slotKey: "status", sourceDoc: "review", sourceRev: { engine: "mayotray.sheet/1", tx, digest: tx.repeat(64) },
      value: { kind: "text", value: "Approved" },
    },
  });
  const { state } = apply(empty, set({ id: "result", elements: [{
    id: "decision", bounds, content: { kind: "link_slot", slotKey: "status" },
  }] }, { id: "other" }), bind("1"));
  const next = apply(state, bind("2"));
  expect(client.renderDeckSvg({ state: next.state })).toEqual(client.renderDeckSvg({ state }));
  expect(next.diff).toMatchObject({ slides: ["result"], elements: ["decision"] });
  expect(next.diff.changedInputs.map(change => change.element.named.key)).toEqual(["slot/status"]);
  expect(next.diff.recomputedDependents.map(change => change.element.named.key).sort()).toEqual(["element/decision", "slide/result"]);
  expect(() => apply(next.state, bind("1"))).toThrow(expect.objectContaining({
    code: "StaleRevision", details: { slotKey: "status" },
  }));
});
