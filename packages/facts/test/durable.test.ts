import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonical, createWasmBrainPort, MemoryStorage, parseCanonical } from "@mayotray/host";
import { expect, it } from "vitest";
import {
  addRule, assertFact, createDurableFacts, createFacts, defaultContext, fact, factsWasmUrl, pattern, positive,
  retractFact, variable,
} from "@mayotray/facts";
import type { DurableKitOptions, Edit } from "@mayotray/facts";

assert(factsWasmUrl);
const module = new WebAssembly.Module(readFileSync(factsWasmUrl));
const brainModule = new WebAssembly.Module(readFileSync(
  process.env.FACTS_TEST_BRAIN_WASM ?? new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm")),
));
const doc = canonical(["test", "facts", "roundtrip", "1"]);
const branch = canonical(["test", "facts", "branch", "1"]);

function open(storage: MemoryStorage, options: Partial<DurableKitOptions> = {}) {
  return createDurableFacts(module, {
    doc, storage, brain: createWasmBrainPort(brainModule), actor: "test",
    authorize: ({ actor }) => actor === "test", sampleContext: () => defaultContext, ...options,
  });
}

it("rejects the Brain module as a Facts engine", () => {
  expect(() => createFacts(brainModule)).toThrow(expect.objectContaining({ code: "EngineMismatch" }));
});

it("commits retry-safe history, reopens it, and resolves historical queries through the real Brain", async () => {
  const storage = new MemoryStorage();
  const source = open(storage);
  expect(parseCanonical(await source.create({ requestId: "init" }))).toMatchObject({
    ok: true, value: { engine: "mayotray.facts/1", tx: "0", changes: null },
  });
  const x = variable("X");
  const standing = fact("member", "a");
  const inherited = fact("eligible", "a");
  const command = {
    requestId: "populate", baseTx: "0",
    edits: [
      assertFact(standing),
      addRule({ id: "eligible", head: pattern("eligible", x), body: [positive(pattern("member", x))] }),
    ],
  };
  const receipt = await source.apply(command);
  expect(parseCanonical(receipt)).toMatchObject({
    ok: true, value: { tx: "1", counts: { changedInputs: 2, recomputedDependents: 1 } },
  });
  expect(await source.apply(command)).toBe(receipt);
  await expect(source.apply({ ...command, edits: [] })).rejects.toMatchObject({ code: "RequestMismatch" });
  await expect(source.apply({ ...command, requestId: "stale" })).rejects.toMatchObject({
    code: "Conflict", details: { headTx: "1" },
  });
  expect(await source.derived()).toEqual({ tx: "1", facts: [inherited] });
  expect(await source.query({ at: "0", goal: [positive(pattern("member", x))], select: ["X"] })).toEqual({
    tx: "0", rows: [],
  });
  const atOne = await source.snapshot();
  const raw = await storage.load(doc, "1");
  expect(raw?.tail.flatMap(entry => entry.patch).map(({ relation }) => relation)).toEqual(["fact", "meta", "rule"]);
  expect(raw?.tail.some(entry => entry.patch.some(row => row.after?.includes('"predicate":"eligible"') && row.relation === "fact")))
    .toBe(false);

  const restartedStorage = new MemoryStorage();
  restartedStorage.importBytes(storage.exportBytes());
  const reopened = open(restartedStorage);
  expect(await reopened.read()).toEqual(atOne);
  expect(await reopened.apply(command)).toBe(receipt);
  const unchanged = await restartedStorage.head(doc);
  const denied = open(restartedStorage, { authorize: input => input.action === "head" });
  await expect(denied.derived()).rejects.toMatchObject({ code: "Forbidden" });
  await expect(denied.apply({
    requestId: "denied", baseTx: "1", edits: [assertFact(fact("member", "b"))],
  })).rejects.toMatchObject({ code: "Forbidden" });
  expect(await restartedStorage.receipt(doc, "denied")).toBeNull();
  await expect(reopened.apply({
    requestId: "bad", baseTx: "1", edits: [assertFact(fact("member", "a", "b"))],
  })).rejects.toMatchObject({ code: "ArityMismatch", details: { editIndex: 0, predicate: "member" } });
  expect(await restartedStorage.head(doc)).toEqual(unchanged);
  expect(await restartedStorage.receipt(doc, "bad")).toBeNull();

  await reopened.fork({ requestId: "fork", at: "1", target: branch });
  const forked = open(restartedStorage, { doc: branch });
  expect((await forked.read()).state).toEqual({ ...atOne.state, tx: "0" });
  expect(await forked.derived()).toEqual({ tx: "0", facts: [inherited] });
  const truncated = await reopened.apply({
    requestId: "remove", baseTx: "1", diffLimit: 0, edits: [retractFact(standing)],
  });
  expect(parseCanonical(truncated)).toMatchObject({
    ok: true, value: { tx: "2", changes: null, truncated: true, counts: { changedInputs: 1, recomputedDependents: 1 } },
  });
  expect(await reopened.changesSince({ tx: "1" })).toMatchObject({
    tx: "2", changes: [{ tx: "2", diff: { changedDerived: { removed: [inherited] }, changedAssertions: { removed: [standing] } } }],
  });
  expect(await reopened.derived()).toEqual({ tx: "2", facts: [] });
  expect(await reopened.explain({ at: "1", fact: inherited })).toMatchObject({
    tx: "1", explanation: { kind: "derived", ruleId: "eligible" },
  });
  await reopened.revertTo({ requestId: "revert", baseTx: "2", tx: "1" });
  expect((await reopened.read()).state).toEqual({ ...atOne.state, tx: "3" });
  expect((await forked.head()).tx).toBe("0");
});

it("round-trips canonical Facts ordering, including supplementary text and signed integers", async () => {
  const storage = new MemoryStorage();
  const source = open(storage);
  const edits: Edit[] = ["🚀", "\uE000", -10, 10, 2, false].map(value => assertFact(fact("order", value)));
  await source.create({ requestId: "init" });
  await source.apply({ requestId: "sort", baseTx: "0", edits });
  const state = (await source.read()).state;
  expect(state.facts).toEqual(["\uE000", "🚀", -10, 2, 10, false].map(value => fact("order", value)));
  expect(source.kit.fromRows(source.kit.toRows(state).reverse())).toEqual(state);
});
