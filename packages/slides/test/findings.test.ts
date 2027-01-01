import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { MemoryStorage, runFindingsConformance } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createDurableSlides, createSlides } from "@mayotray/slides";
import type { Edit, ElementInput, Scalar, SlideInput } from "@mayotray/slides";
import { loadSlidesWasm } from "@mayotray/slides/node";
import { expect, it } from "vitest";

const issuer = "mayotray.slides";
const wasm = loadSlidesWasm();
const slides = createSlides({ wasm });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const empty = slides.init({ ctx }).state;
const bounds = { x: 0, y: 0, width: 914400, height: 914400 };
const badge: ElementInput = { id: "badge", bounds, content: { kind: "link_slot", slotKey: "check" } };
const tile = (id: string): ElementInput => ({
  id, bounds, content: { kind: "shape", shape: "rect", paint: {} },
});
const set = (elements: SlideInput["elements"] = [badge]): Edit => ({
  op: "setDeck", deck: {}, slides: [{ id: "cover", elements }],
});
const deck = (...edits: Edit[]) => slides.apply({ state: empty, baseTx: "0", ctx, edits }).state;
const named = (key: string) => ({ named: { namespace: issuer, key } });

function bind(value: Scalar, tx = "1"): Edit {
  return {
    op: "bind", slot: {
      slotKey: "check", value, sourceDoc: "model",
      sourceRev: { tx, digest: "a".repeat(64), engine: "mayotray.sheet/1" },
    },
  };
}

it("preserves real audit locations and identifies the slot, not the element ID, for Link", () => {
  const link = createLink(loadLinkWasm());
  const states = [
    [deck(set()), "unresolved_slot"],
    [deck(set(), bind({ kind: "text", value: "x".repeat(500) })), "text_overflow"],
    [deck(set(), bind({ kind: "errorCode", value: "#DIV/0!" })), "slot_error"],
  ] as const;
  for (const [state, code] of states) {
    expect(slides.audit({ state })).toEqual([{ code, detail: expect.any(String), location: "slides/cover/elements/badge" }]);
    const report = slides.findings({ state });
    expect(report.coverage).toEqual({ kind: "complete" });
    expect(report.findings).toMatchObject([{
      severity: "error", issuer, code, subject: { resource: { namespace: issuer, segments: ["slides", "cover", "elements", "badge"] } },
      affectedSelectors: [named("slot/check")],
    }]);
    const affected = report.findings[0]!.affectedSelectors![0]!;
    expect(link.selectorOverlaps(named("slot/check"), affected)).toBe(true);
    expect(link.selectorOverlaps(named("slot/badge"), affected)).toBe(false);
  }
});

it("conforms against the real guest, including non-slot issues and both members of overlaps", () => {
  const positive = deck({
    op: "setDeck", deck: {}, slides: [{ id: "cover", layoutId: "missing", elements: [badge, tile("box")] }],
  }, bind({ kind: "text", value: "ok" }));
  const { findings } = runFindingsConformance({
    issuer, wasm, sdk: slides.findings, positive, negative: deck(set(), bind({ kind: "text", value: "ok" })),
  });
  expect(findings).toMatchObject([{
    code: "missing_layout", detail: "missing", severity: "error",
    subject: { resource: { namespace: issuer, segments: ["slides", "cover"] } },
    affectedSelectors: [named("slide/cover")],
  }, {
    code: "overlap", detail: "badge", affectedSelectors: [named("element/box"), named("slot/check")],
  }]);
  expect(() => slides.findings({ state: empty, tx: "9" } as never)).toThrow("InvalidRequest");
});

it("distinguishes repeated causes and stops quadratic reports at an explicit limit", () => {
  const state = deck(set(Array.from({ length: 130 }, (_, index) => tile(`tile${index}`))));
  const report = slides.findings({ state });
  expect(report.coverage).toEqual({ kind: "truncated", reason: "FindingCount", bound: 1024 });
  expect(report.findings).toHaveLength(1024);
  expect(new Set(report.findings.map(item => item.causeKey)).size).toBe(1024);
  expect(() => slides.audit({ state })).toThrow("LimitExceeded");
  const single = deck(set([tile("repeat")]));
  const duplicate = { ...single, slides: Array.from({ length: 3 }, () => single.slides[0]!) };
  const repeated = slides.findings({ state: duplicate });
  expect(repeated.findings.map(item => item.code)).toEqual(Array(4).fill("duplicate_id"));
  expect(new Set(repeated.findings.map(item => item.causeKey)).size).toBe(4);
});

it("finds the historical error after a repair without changing the current audit", async () => {
  const durable = createDurableSlides({
    wasm, store: { actor: "editor", doc: "deck", storage: new MemoryStorage(), brain: createBrain({ wasm: loadBrainWasm() }),
      authorize: () => true, sampleContext: () => ctx },
  });
  await durable.create({ requestId: "create" });
  await durable.apply({ baseTx: "0", requestId: "draft", edits: [set(), bind({ kind: "errorCode", value: "#REF!" })] });
  await durable.apply({ baseTx: "1", requestId: "repair", edits: [bind({ kind: "text", value: "ok" }, "2")] });
  expect(await durable.findings({ at: "1" })).toMatchObject({
    findings: [{ code: "slot_error", affectedSelectors: [named("slot/check")] }],
  });
  expect(await durable.audit({ at: "1" })).toEqual([{
    code: "slot_error", detail: "check: #REF!", location: "slides/cover/elements/badge",
  }]);
  expect(await durable.findings()).toEqual({ version: 1, coverage: { kind: "complete" }, findings: [] });
  expect(await durable.audit()).toEqual([]);
});
