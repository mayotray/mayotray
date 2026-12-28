import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createSheetKit } from "@mayotray/sheet";
import { canonical, OutcomeDag, type OutcomeStore } from "@mayotray/host";
import { sha256 } from "./digest.js";

const digest = (value: unknown) => sha256(canonical(value));
const ctx = { clockMs: "0", seed: "7", timeZone: "UTC", tzVersion: "2026e" };
const set = (col: number, input: string) => ({ op: "set" as const, sheetId: 1, row: 1, col, input });

it("prunes shared losing deltas but keeps immutable summaries and each retained winner replayable", async () => {
  const wasm = new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm"))));
  expect(WebAssembly.Module.imports(wasm)).toEqual([]);
  const kit = createSheetKit(wasm);
  const { state } = kit.apply({ ...kit.init({ names: [], ctx }), baseTx: "0", ctx, edits: [set(2, "=A1*10")] });
  const inputCut = digest([state]);
  const dag = new OutcomeDag();
  async function simulate(name: string, quantity: number) {
    const delta = { baseTx: state.tx, ctx, edits: [set(1, String(quantity))] };
    const result = kit.apply({ state, ...delta });
    return dag.record({ name, inputCut, outputCut: digest([result.state]),
      promoted: digest(delta.edits), score: quantity * 10 }, delta);
  }
  const low = await simulate("low", 1), middle = await simulate("middle", 2), high = await simulate("high", 3);
  const first = await dag.promote("first", [low, middle], middle);
  const second = await dag.promote("second", [middle, high], high);
  const root = await dag.promote("strategy", [first, second], second);
  const before = await dag.lineage(root);
  expect(before.path).toEqual([root, second, high]);
  expect(await dag.pruneRejected([root, first])).toBe(1);
  expect((await dag.lineage(first)).node.score).toBe(20);
  await expect(dag.lineage(low)).rejects.toMatchObject({ code: "DeltaUnavailable" });
  expect(await dag.pruneRejected([root])).toBe(1);
  expect(await dag.pruneRejected([root])).toBe(0);
  await expect(dag.lineage(first)).rejects.toMatchObject({ code: "DeltaUnavailable" });
  const winner = await dag.lineage(root);
  expect(winner).toEqual(before);
  const delta = winner.delta as { baseTx: string; ctx: typeof ctx; edits: ReturnType<typeof set>[] };
  const replay = kit.apply({ state, ...delta });
  expect(digest([replay.state])).toBe(winner.node.outputCut);
  expect(digest(delta.edits)).toBe(winner.node.promoted);
  expect(kit.read({ state: replay.state, sheetId: 1, row: 1, col: 2, height: 1, width: 1 }).rows)
    .toEqual([[["number", "403e000000000000"]]]);
  for (const id of [low, middle, high, first, second, root]) {
    const node = await dag.get(id);
    expect(digest(node)).toBe(id);
    expect(Buffer.byteLength(canonical(node))).toBeLessThan(2048);
  }
});

it("checks the whole reachable set before pruning and verifies stored content on reopen", async () => {
  const node = new Map<string, string>(), delta = new Map<string, string>();
  const store: OutcomeStore = {
    async put(kind, id, text) { ({ node, delta })[kind].set(id, text); },
    async get(kind, id) { return ({ node, delta })[kind].get(id) ?? null; },
    async deleteDelta(id) { return delta.delete(id); },
  };
  const dag = new OutcomeDag(store);
  const summary = { name: "option", inputCut: digest("open"), outputCut: digest("close"),
    promoted: digest("op"), score: 1 };
  const a = await dag.record(summary, ["a"]), b = await dag.record({ ...summary, score: 2 }, ["b"]);
  await expect(dag.record({ ...summary, name: "é".repeat(1000) }, [])).rejects.toMatchObject({ code: "LimitExceeded" });
  await expect(dag.promote("winner", [a], b)).rejects.toMatchObject({ code: "InvalidPromotion" });
  const root = await dag.promote("winner", [a, b], b);
  const reopened = new OutcomeDag(store);
  const expected = await reopened.get(root);
  (expected.children as string[]).reverse();
  expect((await reopened.get(root)).children).toEqual([a, b]);
  node.set(a, node.get(b)!);
  await expect(reopened.pruneRejected([root])).rejects.toMatchObject({ code: "CorruptOutcome" });
  expect(delta.size).toBe(2);
  delta.set(expected.deltaSliceDigest, "[]");
  await expect(reopened.lineage(root)).rejects.toMatchObject({ code: "CorruptDelta" });
});
