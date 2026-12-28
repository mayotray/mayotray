import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
  addRule, assertFact, createFacts, fact, factsWasmUrl, pattern, positive, variable,
} from "@mayotray/facts";
import { createGraph, graphWasmUrl } from "@mayotray/graph";
import { createSheetKit, createWorkbook } from "@mayotray/sheet";
import { buildDigest, canonical, compileBuild, MemoryStorage, UseLog, type Use, type UseStore } from "@mayotray/host";
import { sha256 } from "./digest.js";

const ctx = { clockMs: "0", seed: "7", timeZone: "UTC", tzVersion: "2026e" } as const;
const doc = canonical(["tenant", "sheet", "source", "1"]);
const set = (input: string) => ({ op: "set" as const, sheetId: 1, row: 1, col: 1, input });

async function build(tier: string) {
  const bytes = readFileSync(new URL(import.meta.resolve(`@mayotray/sheet/wasm/${tier}.wasm`)));
  const module = compileBuild(bytes);
  const imports = WebAssembly.Module.imports(module).length;
  expect(imports).toBe(0);
  const digest = await buildDigest(module);
  return { module, digest, imports, kit: createSheetKit(module) };
}

async function prove(log: UseLog, expected: string) {
  const ran: { build: string; id: string }[] = [], advised: string[] = [];
  for await (const { id, record } of log.entries()) {
    if (record.schema === "mayotray.advisory/1") advised.push(record.buildDigest);
    else for (const build of record.builds) ran.push({ build, id });
  }
  assert(factsWasmUrl && graphWasmUrl);
  const factsModule = new WebAssembly.Module(readFileSync(factsWasmUrl));
  const graphModule = new WebAssembly.Module(readFileSync(graphWasmUrl));
  expect(WebAssembly.Module.imports(factsModule)).toEqual([]);
  expect(WebAssembly.Module.imports(graphModule)).toEqual([]);
  const facts = createFacts(factsModule);
  const build = variable("Build"), use = variable("Use");
  const { state } = facts.apply({ ...facts.init(), edits: [
    ...ran.map(({ build, id }) => assertFact(fact("ran", build, id))),
    ...advised.map(digest => assertFact(fact("advised", digest))),
    addRule({ id: "direct", head: pattern("affected", use),
      body: [positive(pattern("advised", build)), positive(pattern("ran", build, use))] }),
  ] });
  expect(facts.query({ state, goal: [positive(pattern("affected", use))], select: ["Use"] }).rows)
    .toMatchObject([{ bindings: [{ value: { value: expected } }] }]);
  expect(facts.explain({ state, fact: fact("affected", expected) }).explanation).toMatchObject({
    kind: "derived", ruleId: "direct", premises: [
      { fact: fact("advised", advised[0]!) }, { fact: fact("ran", advised[0]!, expected) },
    ],
  });
  const graph = createGraph({ wasm: graphModule });
  const ids = new Set(ran.flatMap(({ build, id }) => [build, id]));
  const projection = graph.apply({ ...graph.init({ ctx }), baseTx: "0", ctx, edits: [
    ...[...ids].map(id => ({ op: "addNode" as const, node: { id, kind: "artifact" } })),
    ...ran.map(({ build, id }, i) => ({ op: "addEdge" as const,
      edge: { id: `ran${i}`, kind: "ran", from: build, to: id } })),
  ] });
  expect(graph.blastRadius({ state: projection.state, nodeIds: advised }))
    .toMatchObject([{ nodeId: expected, distance: 1, path: { nodes: [advised[0], expected] } }]);
}

it("isolates the advised build via Facts and Graph and reissues from Monday, not Friday", async () => {
  const fixed = await build("tier3_full"), wrongCell = await build("tier0_calc");
  const storage = new MemoryStorage();
  const book = createWorkbook({ module: fixed.module, storage, doc, sampleContext: () => ctx });
  await book.create({ requestId: "create" });
  await book.apply({ requestId: "monday", baseTx: "0", edits: [set("1200")] });
  const pin = await book.pin();
  const { tx } = pin;
  expect(pin.buildDigest).toBe(fixed.digest);
  const render = (guest: typeof fixed) => async ({ report, inputPins }: Pick<Use, "report" | "inputPins">) => {
    expect(inputPins).toEqual([pin]);
    expect(Object.isFrozen(inputPins[0])).toBe(true);
    const { state, revision } = await book.snapshot({ at: inputPins[0]!.tx });
    expect(revision.digest).toBe(inputPins[0]!.stateDigest);
    const col = guest === wrongCell ? 2 : 1;
    const { rows } = guest.kit.read({ state, sheetId: 1, row: 1, col, width: 1, height: 1 });
    return { builds: [guest.digest], checks: { imports: guest.imports }, output: { report, value: rows[0]![0]! } };
  };
  const log = new UseLog();
  const monday = storage.exportBytes();
  const board = await log.publish({ report: "board", inputPins: [pin] }, render(fixed));
  const bank = await log.publish({ report: "bank", inputPins: [pin] }, render(wrongCell));
  const investor = await log.publish({ report: "investors", inputPins: [pin] }, render(fixed));
  expect(bank.output.value).toEqual(["blank"]);
  expect(await log.affected()).toEqual([]);
  expect(storage.exportBytes()).toEqual(monday);
  await book.apply({ requestId: "friday", baseTx: tx, edits: [set("1800")] });
  const friday = storage.exportBytes();
  await log.advise(wrongCell.digest, "Simulated read from the wrong column");
  const affected = await log.affected();
  expect(affected).toMatchObject([{ id: bank.id, advisories: [{ buildDigest: wrongCell.digest }] }]);
  const replacement = await log.publish({ supersedes: affected[0]!.id }, render(fixed));
  expect(replacement.output).toEqual({ report: "bank", value: board.output.value });
  expect(replacement.use).toMatchObject({ supersedes: bank.id, inputPins: bank.use.inputPins,
    outputDigest: sha256(canonical(replacement.output)), checks: { imports: 0 } });
  expect(replacement.use.outputDigest).not.toBe(bank.use.outputDigest);
  expect(await log.affected()).toEqual(affected);
  await prove(log, bank.id);
  for (const { id, use } of [board, bank, investor]) expect(await log.get(id)).toEqual(use);
  expect(storage.exportBytes()).toEqual(friday);
});

it("only releases after a durable append and detects damaged or duplicate records on reopen", async () => {
  const records = new Map<string, string>();
  const store: UseStore = {
    async append(id, text) {
      if (records.has(id)) return false;
      records.set(id, text);
      return true;
    },
    async get(id) { return records.get(id) ?? null; },
    async *entries() { yield* records; },
  };
  const log = new UseLog(store);
  const buildDigest = sha256("wasm");
  const pin = { doc, tx: "7", engine: "mayotray.sheet/1", buildDigest,
    stateDigest: sha256("state"), commitDigest: sha256("commit") };
  const request = { report: "bank", inputPins: [pin] };
  const render = () => ({ output: { value: 1 }, checks: {}, builds: [buildDigest] });
  const release = vi.fn();
  vi.spyOn(store, "append").mockRejectedValueOnce(new Error("Write failed"));
  await expect(log.publish(request, render).then(release)).rejects.toThrow("Write failed");
  expect(release).not.toHaveBeenCalled();
  await expect(log.publish(request, () => ({ ...render(), builds: ["placeholder"] })))
    .rejects.toMatchObject({ code: "InvalidUse" });
  expect(records.size).toBe(0);
  const { id, use } = await log.publish(request, render);
  const reopened = new UseLog(store);
  const bytes = new Uint8Array([0, 255, 90]);
  const deck = await log.publish({ ...request, report: "deck" }, () => ({ ...render(), output: bytes }));
  expect(deck.use.outputDigest).toBe(sha256(bytes));
  bytes.fill(1);
  expect(deck.output).toEqual(new Uint8Array([0, 255, 90]));
  await expect(reopened.publish(request, render)).rejects.toMatchObject({ code: "AlreadyRecorded" });
  pin.tx = "8";
  expect((await reopened.get(id)).inputPins[0]!.tx).toBe("7");
  records.set(id, canonical({ ...use, checks: { forged: true } }));
  await expect(reopened.affected()).rejects.toMatchObject({ code: "CorruptUse" });
  await expect(reopened.publish({ supersedes: id }, render)).rejects.toMatchObject({ code: "CorruptUse" });
});
