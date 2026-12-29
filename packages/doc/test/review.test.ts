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
