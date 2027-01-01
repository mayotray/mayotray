import { canonical, compileBuild, createWasmBrainPort, MemoryStorage, UseLog } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { createWorkbook } from "@mayotray/sheet";
import { createDurableSlides, SlidesError } from "@mayotray/slides";
import type { Edit, SlideInput } from "@mayotray/slides";
import { createPptxCodec, PptxError } from "@mayotray/slides/pptx";

export const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
export const cover: SlideInput = {
  id: "cover",
  notes: "Check the source before release.",
  elements: [{
    id: "heading",
    bounds: { x: 914400, y: 914400, width: 9144000, height: 914400 },
    content: { kind: "text_box", runs: [{ text: "Quarterly review", bold: true }], textAlign: "left" },
  }],
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function refusal(call: () => unknown, Type: typeof SlidesError | typeof PptxError) {
  try {
    call();
  } catch (error) {
    if (!(error instanceof Type)) throw error;
    assert(error.code === "ErrorValueBlocked" && error.details.errorCode === "#DIV/0!" &&
      error.details.slotKey === "status", "Lost the source error or slot key");
    return { code: error.code, details: error.details };
  }
  throw new Error("An errored value was published");
}

export async function runPublication(bytes: Record<"slides" | "pptx" | "sheet" | "link", BufferSource>) {
  const wasm = compileBuild(bytes.slides);
  const module = compileBuild(bytes.sheet);
  const codec = createPptxCodec({ wasm: bytes.pptx });
  const link = createLink(bytes.link);
  const storage = new MemoryStorage();
  const options = {
    actor: "reviewer", storage, brain: createWasmBrainPort(module), requireBuild: true,
    authorize: () => true, sampleContext: () => ctx, sampleRecordedAtMs: () => ctx.clockMs,
  };
  const sourceDoc = "metrics";
  const sheet = createWorkbook({ module, doc: sourceDoc, ...options });
  const store = { ...options, doc: "review" };
  const deck = createDurableSlides({ wasm, store });
  await sheet.create({ requestId: "init-sheet" });
  await deck.create({ requestId: "init-deck" });
  const start = await deck.pin();
  await deck.apply({
    requestId: "author", baseTx: "0", edits: [{ op: "setDeck", deck: { title: "Results" }, slides: [cover] }],
  });
  const plain = await deck.snapshot();
  const pptx = codec.export(plain.state);
  assert(pptx.bytes[0] === 0x50 && pptx.bytes[1] === 0x4b && pptx.losses.length === 0, "Expected a lossless ZIP export");
  const imported = codec.import(pptx.bytes);
  assert(imported.losses.length === 0 && imported.snapshot.slides.length === 1, "Expected one imported slide");
  const [roundTrip] = deck.kit.renderDeckSvg({ state: imported.snapshot });
  assert(roundTrip?.includes("Quarterly review"), "Lost the slide title");

  const cell = { sheetId: 1, row: 1, col: 1 };
  const mappingVersion = "review-v1";
  const slotKey = "status";
  const subscription = {
    id: "status-link", source: { doc: sourceDoc, element: { sheetCell: cell } },
    target: { doc: store.doc, element: { named: { namespace: "mayotray.slides", key: "slot/status" } } },
    transform: mappingVersion, enabled: true, mode: "push" as const,
  };
  let registry = link.add(link.init(), subscription);
  async function plan(input: string, baseTx: string) {
    await sheet.apply({ requestId: `source-${baseTx}`, baseTx, edits: [{ op: "set", ...cell, input }] });
    const sourceRev = await sheet.head();
    const { changes } = await sheet.changesSince({ tx: baseTx });
    const { deliveries } = link.plan({
      state: registry, sourceDoc, sourceRev,
      changes: changes.flatMap(({ diff }) => [...diff.changedInputs, ...diff.recomputedDependents]
        .map(({ row, col, sheetId }) => ({ element: { sheetCell: { row, col, sheetId } } }))),
    });
    const [delivery] = deliveries;
    assert(delivery && deliveries.length === 1, "Expected one Link delivery");
    const result = await sheet.read({ at: sourceRev.tx, ...cell, width: 1, height: 1 });
    const scalar = result.rows[0]?.[0];
    assert(scalar && (scalar[0] === "text" || scalar[0] === "error"), "Unexpected Sheet cell tag");
    const value = link.validateScalar(scalar[0] === "text"
      ? { kind: "text", value: scalar[1] } : { kind: "errorCode", value: scalar[1] });
    const edit: Edit = { op: "bind", slot: { sourceDoc, sourceRev, slotKey, value } };
    return { edit, sourceRev, requestId: delivery.requestId };
  }

  const { edit, sourceRev, requestId } = await plan("Approved", "0");
  const edits: Edit[] = [{
    op: "setSlide",
    slide: { ...cover, elements: [...cover.elements!, {
      id: "decision", bounds: { x: 914400, y: 2743200, width: 4572000, height: 914400 },
      content: { kind: "link_slot", slotKey },
    }] },
  }, edit];
  const command = { requestId, baseTx: plain.revision.tx, edits };
  const receipt = await deck.apply(command);
  assert(await deck.apply(command) === receipt, "Non-idempotent receipt");
  const end = await deck.pin();
  const snapshot = await deck.snapshot({ at: end.tx });
  const targetRev = snapshot.revision;
  registry = link.recordDelivery({
    state: registry, linkId: subscription.id, sourceRev,
    outcome: { kind: "applied", requestId, targetTx: targetRev.tx, targetRev, mappingVersion },
  });
  const inputPins = [await sheet.pin(sourceRev.tx), end];
  const cut = link.checkCut({
    state: registry, members: inputPins.map(({ doc, tx, stateDigest: digest }) => ({ doc, tx, digest })),
  });
  assert(cut.consistent && cut.settled, "Link cut did not settle");
  const published = await new UseLog().publish({ report: store.doc, inputPins }, async () => ({
    output: await deck.renderDeckSvg({ at: end.tx }), checks: { cut }, builds: inputPins.map(pin => pin.buildDigest),
  }));
  assert(published.output[0]?.includes("Approved"), "SVG did not render the linked text");

  const bad = await plan("=1/0", sourceRev.tx);
  const before = storage.exportBytes();
  const branch = await deck.branchAt(targetRev);
  const draft = await branch.withEdits({ edits: [bad.edit], ctx });
  const audit = deck.kit.audit({ state: draft.state });
  assert(audit.some(item => item.code === "slot_error"), "Missing error audit finding");
  const blocked = [
    refusal(() => deck.kit.renderDeckSvg({ state: draft.state }), SlidesError),
    refusal(() => deck.kit.renderSlideSvg({ state: draft.state, slideId: "cover" }), SlidesError),
    refusal(() => codec.export(draft.state), PptxError),
    refusal(() => codec.export(draft.state, { partial: true }), PptxError),
  ];
  const slice = await deck.slice(start.tx, end.tx, end);
  const detached = createDurableSlides({
    wasm, store: { ...store, storage: new MemoryStorage(), authorize: () => false },
  });
  const replay = await detached.reexecute(slice, { start, end });
  assert(canonical(replay) === canonical({ grade: "re-execute", ...snapshot }), "Detached replay mismatch");
  const after = storage.exportBytes();
  assert(before.length === after.length && before.every((byte, i) => byte === after[i]), "Draft or replay wrote to live storage");
  return canonical({
    pptx: Array.from(pptx.bytes), imported, roundTrip, published, snapshot, registry, audit, blocked, slice, replay,
    storage: new TextDecoder().decode(after),
  });
}
