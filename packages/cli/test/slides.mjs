import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonical, compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink, linkWasmUrl } from "@mayotray/link";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createDurableSlides, createSlides } from "@mayotray/slides";
import { loadSlidesWasm } from "@mayotray/slides/node";
import { createPptxCodec } from "@mayotray/slides/pptx";
import { loadSlidesPptxWasm } from "@mayotray/slides/pptx/node";

const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const bounds = { x: 457200, y: 457200, width: 5486400, height: 914400 };
const title = {
  id: "title", bounds,
  content: { kind: "text_box", textAlign: "left", runs: [{ text: "Review" }] },
};
const edit = { op: "setDeck", deck: { title: "Review" }, slides: [
  { id: "cover", elements: [title] }, { id: "close", notes: "Private notes" },
] };

export async function slides(run, save) {
  const wasm = compileBuild(loadSlidesWasm());
  const kit = createSlides({ wasm });
  const host = createDurableSlides({ wasm, store: {
    doc: "deck", actor: "cli", brain: createBrain({ wasm: loadBrainWasm() }),
    storage: new MemoryStorage(), requireBuild: true,
    sampleContext: () => ctx, authorize: () => true,
  } });
  await host.create({ requestId: "create" });
  await host.apply({ requestId: "deck", baseTx: "0", edits: [edit] });
  const { state } = await host.read();
  const start = await host.pin("0"), end = await host.pin();
  const file = save("deck.json", state);
  const slice = await host.slice("0");
  const history = save("deck.slice", slice);
  const at = ["--kind", "slides", "--at", end.tx, "--pins", save("deck.pins", { start, end })];
  const proof = { members: [end], state: createLink(readFileSync(linkWasmUrl)).init() };
  const catalog = { branches: [], cuts: [{ name: "review", proof }], tags: [{ name: "approved", cut: "review" }] };
  const catalogDigest = createHash("sha256").update(canonical(catalog)).digest("hex");
  const named = save("published.slice", { slice, catalog });
  const pins = save("published.pins", { start, end, catalogDigest });
  const move = { op: "setSlide", slide: { id: "cover", elements: [{ ...title, bounds: { ...bounds, x: -457200 } }] } };
  const candidate = kit.apply({ state, ctx, baseTx: state.tx, edits: [move] });
  const findings = kit.audit({ state: candidate.state });
  assert.ok(findings.some(item => item.code === "off_canvas"));
  const commands = [
    ["inspect", "--skip", "1", "--limit", "1"], ["audit"],
    ["trace", "--target", "element/title"], ["impact", "--target", "slide/cover"],
    ["preview", "--set", canonical(move)],
  ];
  for (const [verb, ...flags] of commands) {
    const status = verb === "preview" ? 2 : 0;
    const result = run([verb, file, ...flags], "", status);
    assert.equal(result.digest, end.stateDigest);
    assert.deepEqual(run([verb, history, ...at, ...flags], "", status), result);
    for (const selector of ["cut:review", "tag:approved"]) {
      assert.deepEqual(run([verb, named, "--at", selector, "--pins", pins, ...flags], "", status), result);
    }
    if (verb === "inspect") {
      assert.deepEqual(result.items, [{ id: "close", layoutId: "", hidden: false, elements: 0 }]);
      assert.equal(result.counts.slides, 2);
      assert.equal(result.omitted, 1);
      assert.ok(!canonical(result).includes("Private notes"));
    } else if (verb === "preview") {
      assert.deepEqual(result.diff, candidate.diff);
      assert.deepEqual(result.audit.items, findings);
    } else if (verb === "trace" || verb === "impact") {
      const { selectors } = kit[verb]({ state, target: flags[1] });
      assert.deepEqual(result.items, selectors.map(selector => ({ selector })));
    }
  }
  const skipped = run(["audit", "-", "--skip", "256"], candidate.state, 2);
  assert.equal(skipped.counts.findings, findings.length);
  assert.equal(skipped.omitted, findings.length);
  const duplicate = { ...state, slides: [state.slides[0], state.slides[0]] };
  assert.ok(run(["audit", "-"], duplicate, 2).items.some(item => item.code === "duplicate_id"));
  run(["inspect", "-", "--partial"], state, 1);
  run(["preview", "-", "--set", '{"op":"unknown"}'], state, 2);
  const flow = { op: "setSlide", slide: { id: "cover", flow: { bounds },
    elements: [{ ...title, slot: { id: "title" } }] } };
  const wide = { op: "setSlot", slotId: "title", slideId: "cover",
    content: { ...title.content, runs: [{ text: "W".repeat(80) }] } };
  const projected = kit.preview({ state, ctx, edits: [flow, wide], diagnostics: true });
  const blocked = run(["preview", "-", "--set", canonical({ edits: [flow, wide] })], state, 2);
  assert.deepEqual(blocked.diff, projected.diff);
  assert.equal(blocked.audit.counts.overflows, 1);
  assert.deepEqual(blocked.audit.items, [{ code: "LayoutOverflow", ...projected.overflows[0] }, ...projected.audit]);
  const codec = createPptxCodec({ wasm: loadSlidesPptxWasm() });
  const bytes = Buffer.from(codec.export(state).bytes);
  const { snapshot } = codec.import(bytes);
  assert.deepEqual(run(["inspect", "-", "--kind", "pptx"], bytes), run(["inspect", "-"], snapshot));
  assert.equal(run(["inspect", "-", "--kind", "xlsx"], bytes, 2).summary, "InvalidWorkbook");
  run(["preview", "-", "--set", canonical(move)], bytes, 1);
  run(["audit", "-", "--kind", "pptx", "--partial"], Buffer.from("PK\x03\x04"), 2);
  const transition = readFileSync(new URL("./transition.pptx", import.meta.url));
  const { losses } = codec.import(transition, { partial: true });
  assert.ok(losses.length > 0);
  for (const verb of ["inspect", "audit"]) {
    run([verb, "-"], transition, 2);
    const report = run([verb, "-", "--partial"], transition);
    assert.equal(report.severity, "warning");
    assert.deepEqual(report.losses, losses);
    assert.equal(report.counts.losses, losses.length);
    assert.equal(report.counts["losses.markup"], codec.summarizeLosses(losses).categories.markup);
  }
}
