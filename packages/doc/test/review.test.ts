import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createDoc, createDurableDoc, isRangeConflict, type Edit, type RevisionOp, type Snapshot } from "@mayotray/doc";
import { createDocxCodec } from "@mayotray/doc/docx";
import { loadDocxWasm } from "@mayotray/doc/docx/node";
import { loadDocWasm } from "@mayotray/doc/node";
import { canonical, compileBuild, MemoryStorage } from "@mayotray/host";
import { expect, it } from "vitest";

const wasm = compileBuild(loadDocWasm());
const doc = createDoc({ wasm });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const template: Edit = {
  op: "setTemplate", root: { kind: "document", title: "Terms" },
  nodes: [{ id: "intro", kind: "section", title: "", blocks: [
    { id: "days", kind: "paragraph", rows: [[{ kind: "literal", text: "📅30, 30" }]] },
    { id: "tail", kind: "paragraph", rows: [[{ kind: "literal", text: " days" }]] },
  ] }],
};
const input = (state: Snapshot, actor = "writer") => ({ state, ctx, baseTx: state.tx, actor });
const before = doc.apply({ state: doc.init({ ctx }).state, baseTx: "0", ctx, edits: [template] }).state;
const span = (start: number, end = start, state = before, blockId = "days") =>
  doc.range({ state, blockId, start, end });
const replace = (start: number, end: number, text: string): RevisionOp => ({ op: "replace", range: span(start, end), text });
const proposalId = "term";
const proposal = { proposalId, ops: [replace(2, 4, "45")] };
const markdown = (state: Snapshot) => doc.renderMarkdown({ state });

it("round-trips pending and resolved review separately from publication and preserves canonical rows", () => {
  const codec = createDocxCodec({ wasm: loadDocxWasm() });
  const { state: pending, diff } = doc.propose({
    ...input(before), proposalId, ops: [replace(2, 4, ""), replace(2, 2, "45")],
  });
  expect(markdown(pending)).toEqual(markdown(before));
  expect(diff.blocks).toEqual([]);
  expect(diff.changedInputs.map(c => c.element.named.key)).toEqual(["review"]);
  expect(doc.diffRevisions({ before, after: pending })).toEqual(diff);
  const decision = { ...input(pending, "editor"), proposalId };
  const accepted = doc.acceptProposal(decision).state;
  const rejected = doc.rejectProposal(decision).state;
  expect(markdown(accepted)).toContain("📅45, 30");
  expect(markdown(rejected)).toEqual(markdown(before));
  expect(accepted.doc_review?.proposals[0]).toMatchObject({ status: "accepted", actor: "writer", resolvedBy: "editor" });
  expect(rejected.doc_review?.proposals[0]).toMatchObject({ status: "rejected", actor: "writer", resolvedBy: "editor" });
  for (const state of [pending, accepted, rejected]) {
    const { bytes, losses } = codec.export(state);
    expect(losses).toEqual([]);
    expect(codec.import(bytes)).toEqual({ snapshot: state, losses });
    expect(codec.export(codec.import(bytes).snapshot).bytes).toEqual(bytes);
    expect(doc.fromRows(doc.toRows(state).reverse())).toEqual(state);
  }
  expect(() => doc.acceptProposal({ ...input(rejected), proposalId })).toThrow("InvalidRequest");
  expect(() => doc.propose({ ...input(accepted), ...proposal })).toThrow("InvalidRequest");
});

it("rejects overlaps even after the original text is restored and applies no prefix of a conflicting group", () => {
  const pending = doc.propose({ ...input(before), proposalId, ops: [replace(6, 8, "60"), ...proposal.ops] }).state;
  const moved = doc.direct({ ...input(pending), ops: [replace(2, 4, "90")] }).state;
  const restored = doc.direct({ ...input(moved), ops: [{ op: "replace", range: span(2, 4, moved), text: "30" }] }).state;
  const original = canonical(restored);
  expect(() => doc.acceptProposal({ ...input(restored), proposalId }))
    .toThrow(expect.objectContaining({ code: "RangeConflict", details: { blockId: "days" } }));
  expect(canonical(restored)).toBe(original);
  expect(markdown(restored)).toEqual(markdown(before));
  expect(() => doc.remap({ state: restored, range: span(2, 4) })).toThrow(expect.toSatisfy(isRangeConflict));
  const shifted = doc.direct({ ...input(pending), ops: [replace(0, 0, "😀 ")] }).state;
  expect(doc.remap({ state: shifted, range: span(2, 4) })).toEqual(span(5, 7, shifted));
  expect(markdown(doc.acceptProposal({ ...input(shifted), proposalId }).state)).toContain("😀 📅45, 60");
  for (const bad of [replace(1, 2, ""), replace(0, 1, ""), replace(0, 9, ""), replace(6, 4, "")]) {
    expect(() => doc.direct({ ...input(before), ops: [bad] })).toThrow();
  }
  expect(() => doc.direct({ ...input(before, ""), ops: proposal.ops })).toThrow("InvalidRequest");
});

it("treats boundary edits and zero-width anchors as structure, including a split after a join", () => {
  const pending = doc.propose({ ...input(before), proposalId, ops: [
    { op: "addAnchor", threadId: "c", text: "check", range: span(0, 0, before, "tail") },
    { op: "join", range: span(8), rightId: "tail" },
  ] }).state;
  expect(pending.doc_nodes).toEqual(before.doc_nodes);
  expect(pending.doc_review?.anchors).toEqual([]);
  const joined = doc.acceptProposal({ ...input(pending), proposalId }).state;
  expect(joined.doc_nodes[0]?.blocks.map(b => b.id)).toEqual(["days"]);
  expect(joined.doc_review?.anchors).toMatchObject([{ blockId: "days", offset: 8, commentId: "c" }]);
  const split = doc.direct({ ...input(joined), ops: [{ op: "split", range: span(8, 8, joined), rightId: "new" }] }).state;
  expect(doc.remap({ state: split, range: span(1, 5, before, "tail") })).toEqual(span(1, 5, split, "new"));
  expect(split.doc_review?.anchors).toMatchObject([{ blockId: "new", offset: 0 }]);
  expect(markdown(split)).toBe(markdown(before));
  const removed = doc.direct({ ...input(split), ops: [
    { op: "removeAnchor", threadId: "c", range: span(0, 0, split, "new") },
  ] }).state;
  expect(removed.doc_review?.anchors).toEqual([]);
  expect(removed.doc_nodes).toEqual(split.doc_nodes);
});

it("remaps only the addressed bullet or table cell and round-trips tracked edits and anchors", () => {
  const codec = createDocxCodec({ wasm: loadDocxWasm() });
  const lit = (text: string) => ({ kind: "literal" as const, text });
  const initial = doc.apply({ state: doc.init({ ctx }).state, baseTx: "0", ctx, edits: [{
    op: "setTemplate", root: { kind: "document", title: "Terms" },
    nodes: [{ id: "terms", kind: "section", title: "", blocks: [
      { id: "items", kind: "bullets", rows: [[lit("📅30")], [lit("📅3"), lit("0")]] },
      { id: "rates", kind: "table", rows: [[lit("📅30"), lit("📅30")], [lit("📅30"), lit("📅30")]] },
    ] }],
  }] }).state;
  const item = { blockId: "items", row: 1 };
  const cell = { blockId: "rates", row: 1, column: 1 };
  const targets = [item, cell];
  for (const address of targets) {
    for (const [start, end] of [[1, 1], [0, 1], [4, 5]] as const) {
      const range = doc.range({ state: initial, ...address, start, end });
      expect(() => doc.direct({ ...input(initial), ops: [{ op: "replace", range, text: "x" }] })).toThrow("InvalidRequest");
    }
  }
  for (const address of [{ ...item, row: 2 }, { ...item, column: 0 }, { ...cell, column: 2 }, { blockId: "rates", row: 1 }]) {
    const range = doc.range({ state: initial, ...address, start: 0 });
    expect(() => doc.remap({ state: initial, range })).toThrow("InvalidRequest");
  }
  const ops = targets.flatMap((address): RevisionOp[] => [
    { op: "replace", range: doc.range({ state: initial, ...address, start: 2, end: 4 }), text: "120" },
    { op: "addAnchor", range: doc.range({ state: initial, ...address, start: 4 }), threadId: address.blockId, text: "Check" },
  ]);
  const { state: pending } = doc.propose({ ...input(initial), proposalId, ops });
  expect(markdown(pending)).toEqual(markdown(initial));
  const shifted = doc.direct({ ...input(pending), ops: [
    { op: "replace", range: doc.range({ state: pending, ...cell, column: 0, start: 2, end: 4 }), text: "5" },
    { op: "replace", range: doc.range({ state: pending, ...item, start: 0 }), text: "😀" },
  ] }).state;
  expect(doc.remap({ state: shifted, range: ops[0]!.range })).toMatchObject({ ...item, start: 4, end: 6 });
  expect(doc.remap({ state: shifted, range: ops[2]!.range })).toMatchObject({ ...cell, start: 2, end: 4 });
  const decision = { ...input(shifted, "editor"), proposalId };
  const { state: accepted, diff } = doc.acceptProposal(decision);
  const rejected = doc.rejectProposal(decision).state;
  expect(diff.blocks).toEqual(["items", "rates"]);
  expect(markdown(accepted)).toContain("- 📅30\n- 😀📅120");
  expect(markdown(accepted)).toContain("| 📅5 | 📅120 |");
  expect(accepted.doc_review?.anchors).toMatchObject([{ ...item, offset: 7 }, { ...cell, offset: 5 }]);
  expect(rejected.doc_nodes).toEqual(shifted.doc_nodes);
  expect(rejected.doc_review?.anchors).toEqual([]);
  for (const state of [pending, shifted, accepted, rejected]) {
    expect(doc.fromRows(doc.toRows(state).reverse())).toEqual(state);
    expect(codec.import(codec.export(state).bytes)).toEqual({ snapshot: state, losses: [] });
  }
  const wrong = doc.range({ state: accepted, ...cell, row: 0, start: 4 });
  expect(() => doc.direct({ ...input(accepted), ops: [{ op: "removeAnchor", range: wrong, threadId: "rates" }] }))
    .toThrow(expect.toSatisfy(isRangeConflict));
  const removed = doc.direct({ ...input(accepted), ops: [{ op: "removeAnchor", range: ops[3]!.range, threadId: "rates" }] }).state;
  expect(removed.doc_review?.anchors).toMatchObject([{ ...item }]);
  const point = doc.range({ state: initial, ...cell, start: 3 });
  const comment = doc.propose({ ...input(initial), proposalId: "note", ops: [
    { op: "addAnchor", range: point, threadId: "question", text: "Confirm" },
  ] }).state;
  const stale = doc.direct({ ...input(comment), ops: [ops[2]!] }).state;
  expect(() => doc.acceptProposal({ ...input(stale), proposalId: "note" })).toThrow(expect.toSatisfy(isRangeConflict));
  expect(codec.export(stale, { partial: true }).losses).toMatchObject([{ code: "Revisions", location: "note" }]);
  const conflict = doc.direct({ ...input(pending), ops: [
    { op: "replace", range: doc.range({ state: pending, ...cell, start: 2, end: 4 }), text: "7" },
  ] }).state;
  expect(() => doc.acceptProposal({ ...input(conflict), proposalId })).toThrow(expect.toSatisfy(isRangeConflict));
  expect(() => codec.export(conflict)).toThrow("Unsupported");
  expect(codec.export(conflict, { partial: true }).losses).toMatchObject([{ code: "Revisions", location: proposalId }]);
});

it("keeps 200 same-offset review decisions independent across a list and a grid", () => {
  const rows = Array.from({ length: 100 }, () => [{ kind: "literal" as const, text: "old" }]);
  const state = doc.apply({ state: doc.init({ ctx }).state, baseTx: "0", ctx, edits: [{
    op: "setTemplate", root: { kind: "document", title: "" },
    nodes: [{ id: "terms", kind: "section", title: "", blocks: [
      { id: "list", kind: "bullets", rows }, { id: "grid", kind: "table", rows },
    ] }],
  }, { op: "requireProposals", actor: "editor" }] }).state;
  const edits: Edit[] = Array.from({ length: 200 }, (_, i) => {
    const address = i < 100 ? { blockId: "list", row: i } : { blockId: "grid", row: i - 100, column: 0 };
    const range = doc.range({ state, ...address, start: 0, end: i % 10 === 0 ? 0 : 3 });
    return { op: "propose", actor: "writer", proposalId: `p${i}`, ops: [i % 10 === 0
      ? { op: "addAnchor", range, threadId: `c${i}`, text: "check" }
      : { op: "replace", range, text: "new" }] };
  });
  const pending = doc.apply({ state, ctx, baseTx: state.tx, edits }).state;
  const codec = createDocxCodec({ wasm: loadDocxWasm() });
  expect(codec.import(codec.export(pending).bytes)).toEqual({ snapshot: pending, losses: [] });
  const accepted = doc.apply({ state: pending, ctx, baseTx: pending.tx, edits: pending.doc_review!.proposals.map(p =>
    ({ op: "acceptProposal", proposalId: p.proposalId, actor: "editor" })) }).state;
  expect(accepted.doc_review?.history).toHaveLength(200);
  expect(accepted.doc_review?.anchors).toHaveLength(20);
  expect(markdown(accepted).match(/new/g)).toHaveLength(180);
});

it("binds review decisions to the durable host actor, reopens sparse rows and replays offline", async () => {
  const brain = createBrain({ wasm: loadBrainWasm() });
  let storage = new MemoryStorage();
  const open = (actor: string) => createDurableDoc({
    wasm, store: { actor, storage, doc: "terms", brain, requireBuild: true, authorize: () => true, sampleContext: () => ctx },
  });
  const editor = open("editor");
  await editor.create({ requestId: "new" });
  await editor.apply({ requestId: "start", baseTx: "0", edits: [template] });
  await editor.apply({ requestId: "review", baseTx: "1", edits: [{ op: "requireProposals", actor: "editor" }] });
  const writer = open("writer");
  await writer.apply({ requestId: "suggest", baseTx: "2", edits: [{ op: "propose", actor: "writer", ...proposal }] });
  const decision = { requestId: "accept", baseTx: "3", edits: [{ op: "acceptProposal", actor: "editor", proposalId }] satisfies Edit[] };
  await expect(writer.apply(decision)).rejects.toMatchObject({ code: "InvalidRequest" });
  for (const edit of [template, { op: "direct", actor: "writer", ops: proposal.ops },
    { op: "acceptProposal", actor: "writer", proposalId }] satisfies Edit[]) {
    await expect(writer.apply({ ...decision, edits: [edit] })).rejects.toMatchObject({ code: "ProposalRequired" });
  }
  await editor.apply(decision);
  storage = MemoryStorage.importBytes(storage.exportBytes());
  const cold = open("reader");
  expect(await cold.renderMarkdown()).toContain("📅45, 30");
  expect(await cold.renderMarkdown({ at: "3" })).toBe(markdown(before));
  const slice = await cold.slice("0");
  expect(await cold.reexecute(slice, { start: await cold.pin("0"), end: slice.end }))
    .toEqual({ grade: "re-execute", ...await cold.snapshot() });
});
