import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { expect, it } from "vitest";
import { createSelections, type SelectionOptions } from "../src/index.js";
import { createSqliteSelectionLog } from "../src/sqlite.js";

const brain = () => createBrain({ wasm: loadBrainWasm() });
const key = { doc: "mug", name: "Handle" };
const head = (tx: string) => ({ engine: "photo/1", tx, digest: "a".repeat(64) });
const inputs = [{ mask: "handle.png" }, { mask: "rim.png" }];
const block = { runtime: "mask/1", source: "handle.png" };
type Mask = { mask: string };

it("reopens a refined mask and its original with a fresh Brain and no resolver installed for the saved runtime", async () => {
  const dir = mkdtempSync(join(tmpdir(), "selection-"));
  const path = join(dir, "mug.db");
  const options = { actor: "artist", authorize: () => true, head: async () => head("1") };
  try {
    const save = async () => {
      using storage = createSqliteStore({ path });
      const selections = createSelections<Mask>({
        ...options, brain: brain(), log: createSqliteSelectionLog(storage),
        resolve: rule => rule.inputs.map(ref => ref.mask === rule.block.source),
      });
      const first = await selections.define({ ...key, inputs, block }, null);
      const next = await selections.define({
        ...key, inputs: [...inputs, { mask: "handle-edge.png" }], block: { ...block, source: "handle-edge.png" },
      }, first.revision.tx);
      expect(next.base).toEqual(first.revision);
      expect(next.definitionTx).not.toBe(first.definitionTx);
      return { first, next };
    };
    const { first, next } = await save();
    using storage = createSqliteStore({ path });
    const reopened = createSelections<Mask>({
      ...options, brain: brain(), log: createSqliteSelectionLog(storage), resolve: () => null,
    });
    expect((await reopened.read(key)).result?.refs).toEqual([{ mask: "handle-edge.png" }]);
    expect((await reopened.read(key, first.revision.tx)).result?.refs).toEqual([inputs[0]]);
    await expect(reopened.define(first.rule, first.revision.tx)).rejects.toMatchObject({ code: "SelectionConflict" });
    expect(await reopened.read(key)).toEqual(next);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("pins a child to its parent's resolved inputs and keeps the rule stable on a source edit", async () => {
  let tx = "1";
  const changes: boolean[] = [];
  const options: SelectionOptions<Mask> = {
    actor: "artist", brain: brain(), authorize: () => true, head: async () => head(tx),
    resolve: (rule, input) => rule.inputs.map(ref => rule.block.source === "all" ||
      (input.tx === "1" && ref.mask === rule.block.source)),
    onChange: event => changes.push(event.membershipChanged),
  };
  const selections = createSelections(options);
  const parent = await selections.define({ ...key, name: "Mug", inputs, block: { ...block, source: "all" } }, null);
  const child = await selections.define({ ...key, inputs: parent.result!.refs, block }, null);
  expect(child.result?.refs).toEqual([inputs[0]]);
  tx = "2";
  expect(await selections.reconcile(false)).toHaveLength(2);
  expect(await selections.reconcile(true)).toEqual([]);
  const refreshed = await selections.read(key);
  expect(refreshed.definitionTx).toBe(child.definitionTx);
  expect(refreshed.result?.refs).toEqual([]);
  expect(refreshed.input).toEqual(head(tx));
  expect(changes).toEqual([true, true, false, true]);
});

it("rejects a source change during evaluation and isolates concurrent definitions", async () => {
  let tx = "1";
  const selections = createSelections<Mask>({
    actor: "artist", brain: brain(), authorize: () => true, head: async () => head(tx),
    resolve() {
      tx = "2";
      return [true, false];
    },
  });
  const rule = { ...key, inputs, block };
  await expect(selections.define(rule, null)).rejects.toMatchObject({ code: "SelectionConflict" });
  await expect(selections.read(key)).rejects.toMatchObject({ code: "UnknownSelection" });
  const attempts = await Promise.allSettled([selections.define(rule, null), selections.define(rule, null)]);
  expect(attempts.filter(item => item.status === "fulfilled")).toHaveLength(1);
  expect(attempts.find(item => item.status === "rejected")?.reason.code).toBe("SelectionConflict");
});

it("reports changed coverage with stable refs and preserves the last good artifact on failure", async () => {
  let tx = "1";
  const changes: boolean[] = [];
  const selections = createSelections<string>({
    actor: "artist", brain: brain(), authorize: () => true, head: async () => head(tx),
    resolve: () => ({
      membership: [true],
      artifact: { mediaType: "application/octet-stream", base64: tx === "3" ? "invalid!" : btoa(tx) },
    }),
    onChange: event => changes.push(event.membershipChanged),
  });
  const first = await selections.define({ ...key, inputs: ["image"], block }, null);
  tx = "2";
  const second = await selections.refresh(key);
  expect(second.result?.refs).toEqual(first.result?.refs);
  expect(second.result?.artifact?.base64).toBe(btoa("2"));
  tx = "3";
  const failed = await selections.refresh(key);
  expect(failed.failure).toBe("EvaluationFailed");
  expect(failed.result).toEqual(second.result);
  expect(failed.input.tx).toBe("3");
  expect(changes).toEqual([true, true, false]);
});
