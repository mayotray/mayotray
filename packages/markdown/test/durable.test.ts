import { expect, it } from "vitest";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createDurableMarkdown, fromRows, toRows, type Snapshot } from "@mayotray/markdown";
import { loadMarkdownWasm } from "@mayotray/markdown/node";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const source = "---\ntitle: Report\n---\n# Plan\n\n- [ ] Check [[Totals]]\n- [x] Sign off\n";

function open(storage: MemoryStorage, doc = "report") {
  return createDurableMarkdown({ wasm: compileBuild(loadMarkdownWasm()), store: {
    storage, doc, actor: "editor", requireBuild: true, authorize: () => true,
    brain: createBrain({ wasm: loadBrainWasm() }), sampleContext: () => ctx,
  } });
}

it("restores sparse rows in authored order and refuses duplicate or missing positions", () => {
  const tasks = Array.from({ length: 12 }, (_, taskIndex) => ({ taskIndex, text: `Item ${taskIndex}`, checked: false }));
  const state: Snapshot = {
    engine: "mayotray.markdown/1", schema: 1, tx: "2", frontmatter: { review: { approved: false, scores: [4, 5] } },
    markdown: tasks.map(task => `- [ ] ${task.text}\n`).join(""), sections: [], links: [], tasks,
  };
  const rows = toRows(state);
  expect(fromRows(rows.toReversed())).toEqual(state);
  expect(() => fromRows([...rows, rows[0]!])).toThrowError(expect.objectContaining({ code: "CorruptHistory" }));
  expect(() => fromRows(rows.filter(r => r.relation !== "task" || r.key !== "0")))
    .toThrowError(expect.objectContaining({ code: "CorruptHistory" }));
});

it("replays a measured edit without writes and invalidates only the changed projections", async () => {
  const storage = new MemoryStorage();
  const report = open(storage);
  await report.create({ requestId: "new" });
  await report.apply({ requestId: "write", baseTx: "0", edits: [{ op: "setMarkdown", source }] });
  const start = await report.pin();
  const original = await report.read();
  const edit = { requestId: "complete", baseTx: start.tx, edits: [
    { op: "toggleTask" as const, taskIndex: original.state.tasks[0]!.taskIndex },
  ] };
  const receipt = await report.apply(edit);
  const end = await report.pin();
  const cold = open(MemoryStorage.importBytes(storage.exportBytes()));
  expect(await cold.apply(edit)).toBe(receipt);
  expect((await cold.extract({ at: start.tx })).tasks[0]?.checked).toBe(false);
  expect((await cold.extract()).tasks[0]?.checked).toBe(true);
  expect(await cold.parse({ at: start.tx })).toEqual(report.kit.ast({ state: original.state }));
  expect(await cold.ast()).toEqual(report.kit.parse({ state: (await cold.read()).state }));
  expect(await cold.renderHtml({ at: start.tx })).toEqual(report.kit.renderHtml(source));
  const slice = await cold.slice(start.tx);
  const detached = new MemoryStorage();
  const before = detached.exportBytes();
  const replay = await open(detached).reexecute(slice, { start, end });
  expect(detached.exportBytes()).toEqual(before);
  expect(replay).toEqual({ grade: "re-execute", ...await cold.snapshot() });
  expect(slice.tail[0]!.patch.map(row => row.relation).sort()).toEqual(["document", "meta", "task"]);
  const diff = (await cold.changesSince({ tx: start.tx })).changes[0]!.diff;
  const link = createLink({ wasm: loadLinkWasm() });
  const bindings = ["document", "frontmatter", "sections", "tasks", "links"].map(key => ({
    id: key, enabled: true, mode: "push" as const, transform: "",
    source: { doc: "report", element: { named: { namespace: "mayotray.markdown", key } } },
    target: { doc: "summary", element: { named: { namespace: "review", key } } },
  }));
  const { deliveries } = link.plan({ state: link.add(link.init(), bindings), sourceDoc: "report",
    sourceRev: replay.revision, changes: [...diff.changedInputs, ...diff.recomputedDependents] });
  expect(deliveries.map(d => d.link.id).sort()).toEqual(["document", "tasks"]);
});

it("retains historical frontmatter across sparse edits, forks and forward reverts", async () => {
  const storage = new MemoryStorage();
  const report = open(storage);
  await report.create({ requestId: "new" });
  await report.apply({ requestId: "write", baseTx: "0", edits: [{ op: "setMarkdown", source }] });
  const { state } = await report.read();
  const original = await report.renderMarkdown();
  await report.apply({ requestId: "review", baseTx: "1", edits: [
    { op: "setFrontmatterKey", key: "review", value: { approved: true, scores: [4, 5] } },
  ] });
  expect((await report.extract()).frontmatter.review).toEqual({ approved: true, scores: [4, 5] });
  expect((await report.slice("1")).tail[0]!.patch.map(row => row.relation).sort()).toEqual(["frontmatter", "meta"]);
  expect(await report.renderMarkdown({ at: "1" })).toEqual(original);
  await report.fork({ requestId: "fork", target: "copy", at: "1" });
  expect((await open(storage, "copy").snapshot()).state).toEqual({ ...state, tx: "0" });
  await report.revertTo({ requestId: "revert", baseTx: "2", tx: "1" });
  expect((await report.snapshot()).state).toEqual({ ...state, tx: "3" });
});

it("replays block removal and insertion against the updated tree and round-trips the result", async () => {
  const storage = new MemoryStorage();
  const report = open(storage);
  await report.create({ requestId: "new" });
  await report.apply({ requestId: "write", baseTx: "0", edits: [
    { op: "setMarkdown", source: "one\n# H\ntwo\n```\ncode\n" },
  ] });
  const start = await report.pin();
  await report.apply({ requestId: "edit", baseTx: start.tx, edits: [
    { op: "deleteBlock", blockIndex: 1 }, { op: "insertBlock", blockIndex: 3, markdown: "outside" },
  ] });
  const end = await report.pin();
  const cold = open(MemoryStorage.importBytes(storage.exportBytes()));
  const text = await cold.renderMarkdown();
  expect(text).toBe("one\n\ntwo\n```\ncode\n```\n\noutside\n");
  expect(cold.kit.parse(text)).toEqual(await cold.ast());
  expect(await cold.reexecute(await cold.slice(start.tx), { start, end })).toEqual({
    grade: "re-execute", ...await report.snapshot(),
  });
});

it("re-executes Unicode keys and nullable nested metadata from canonical history", async () => {
  const storage = new MemoryStorage();
  const report = open(storage);
  await report.create({ requestId: "new" });
  await report.apply({ requestId: "source", baseTx: "0", edits: [
    { op: "setMarkdown", source: "\uFEFF--- \ntítulo:\n  - 名: Ada\n    draft: null\nweight: 1.0000000000000000001\n---\n# Page\n" },
  ] });
  const start = await report.pin();
  const edit = { op: "setFrontmatterKey", key: "reviewed", value: false } as const;
  await report.apply({ requestId: "review", baseTx: start.tx, edits: [edit] });
  const snapshot = await report.snapshot();
  expect(snapshot.state.frontmatter).toEqual({
    "": [["título", [{ "": [["名", "Ada"]], draft: null }]]], reviewed: false, weight: "1.0000000000000000001",
  });
  const slice = await report.slice(start.tx);
  expect(slice.tail[0]!.patch.map(row => row.relation).sort()).toEqual(["frontmatter", "meta"]);
  const cold = open(MemoryStorage.importBytes(storage.exportBytes()));
  expect(await cold.renderMarkdown()).toContain("名: Ada");
  expect(await open(new MemoryStorage()).reexecute(slice, { start, end: await report.pin() })).toEqual({
    grade: "re-execute", ...snapshot,
  });
});
