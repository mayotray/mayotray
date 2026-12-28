import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createEmulate } from "@mayotray/emulate";
import { loadEmulateWasm } from "@mayotray/emulate/node";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createPipeline } from "@mayotray/pipeline";
import { loadPipelineWasm } from "@mayotray/pipeline/node";
import { createBrainPort, createSheetKit } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { expect, it } from "vitest";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };

it("binds tagged create retries to the engine on both Brain ports", () => {
  const fingerprint = "a".repeat(64);
  const engine = "mayotray.table/1";
  const other = "mayotray.calendar/1";
  const head = { engine, tx: "1", digest: "b".repeat(64) };
  const prior = { engine, fingerprint, tx: "0" };
  const request = { method: "create", engine, fingerprint, prior, head, baseTx: null, at: null, sourceHead: null };
  for (const brain of [createBrain({ wasm: loadBrainWasm() }), createBrainPort({ wasm: loadSheetWasm("tier0_calc") })]) {
    expect(brain.plan(request)).toEqual({ action: "reuse", tx: "0" });
    for (const mismatch of [{ engine: other }, { head: { ...head, engine: other } },
      { prior: { ...prior, engine: other } }, { prior: { tx: "0", fingerprint } }]) {
      expect(() => brain.plan({ ...request, ...mismatch })).toThrowError(expect.objectContaining({ code: "EngineMismatch" }));
    }
  }
});

it("checks serials before conversion, carries midnight and folds Unicode literals symmetrically", () => {
  const sheet = createSheetKit({ wasm: loadSheetWasm("tier3_full") });
  const cases = [
    ["=DAYS(1E25,1E24)", ["error", "#NUM!"]],
    ["=DAYS(1E24,1E25)", ["error", "#NUM!"]],
    ["=DAYS(2958466,2958465)", ["error", "#NUM!"]],
    ["=DAYS(45659.1,45658.9)", ["number", "3ff0000000000000"]],
    ['=TEXT(45658.999999,"yyyy-mm-dd hh:mm:ss")', ["text", "2025-01-02 00:00:00"]],
    ['=TEXT(2958465.999999,"yyyy-mm-dd hh:mm:ss")', ["error", "#NUM!"]],
    ['=REGEXTEST("Σ","(?i)^ς$")', ["boolean", true]],
    ['=REGEXTEST("ς","(?i)^Σ$")', ["boolean", true]],
    ['=REGEXTEST("k","(?i)^K$")', ["boolean", true]],
    ['=REGEXTEST("K","(?i)^k$")', ["boolean", true]],
    ['=REGEXTEST("k","^K$")', ["boolean", false]],
  ];
  const edits = cases.map(([input], i) => ({ op: "set", sheetId: 1, row: i + 1, col: 1, input }));
  const { state } = sheet.apply({ ...sheet.init({ names: [], ctx }), baseTx: "0", ctx, edits });
  for (const [i, [input, expected]] of cases.entries()) expect(state.cells[i].value, input).toEqual(expected);
});

function planDiff({ state, diff }, count) {
  const changes = [...diff.changedInputs, ...diff.recomputedDependents];
  expect(changes).toHaveLength(count);
  const link = createLink({ wasm: loadLinkWasm() });
  const sourceRev = { engine: state.engine, tx: state.tx, digest: "f".repeat(64) };
  expect(link.plan({ state: link.init(), sourceDoc: "source", sourceRev, changes }).deliveries).toEqual([]);
}

it("bounds the combined Pipeline run and step changes, including definition edits", () => {
  const pipeline = createPipeline({ wasm: loadPipelineWasm() });
  function batch(steps, runs, defineInBatch) {
    const nodes = Array.from({ length: steps }, (_, i) => ({
      id: `n${i}`, kind: i === 0 ? "trigger" : i === steps - 1 ? "sink" : "transform",
    }));
    const edges = nodes.slice(1).map(({ id }, i) => ({ from: nodes[i].id, to: id, port: "main" }));
    const define = { op: "setDefinition", definition: { name: "Test", version: 1, nodes, edges } };
    const initial = pipeline.init({ ctx }).state;
    const state = defineInBatch ? initial : pipeline.apply({ state: initial, baseTx: "0", ctx, edits: [define] }).state;
    const edits = Array.from({ length: runs }, (_, i) => ({ op: "startRun", runId: `r${i}`, atUtc: 0, payload: [] }));
    if (defineInBatch) edits.unshift(define);
    return pipeline.apply({ state, baseTx: state.tx, ctx, edits });
  }
  planDiff(batch(64, 63, false), 4095);
  planDiff(batch(64, 63, true), 4096);
  expect(() => batch(63, 64, true)).toThrowError(expect.objectContaining({ code: "LimitExceeded" }));
  expect(() => batch(65, 64, true)).toThrowError(expect.objectContaining({ code: "LimitExceeded" }));
}, 30_000);

it("bounds the combined Emulate row, field and binding changes on reset", () => {
  const emulate = createEmulate({ wasm: loadEmulateWasm() });
  const fields = Array.from({ length: 64 }, (_, i) => ({ key: `x${i}`, type: i ? "text" : "id" }));
  const service = { id: "test", version: 1, routes: [], maxRows: 1024, inputs: ["a", "b"],
    collections: [{ id: "c", primaryKey: "x0", fields }] };
  const { state } = emulate.init({ ctx, blueprint: { services: [service] } });
  function reset(rows, bindings) {
    const collections = Array.from({ length: rows }, (_, i) => ({
      service: "test", collection: "c", key: `id${i}`,
      fields: fields.map(({ key }) => ({ key, value: { kind: "text", value: `id${i}` } })),
    }));
    const inputs = service.inputs.slice(0, bindings).map(name => ({ name, service: "test", value: { kind: "text", value: name } }));
    return emulate.apply({ state, baseTx: "0", ctx, edits: [{ op: "reset", seed: { collections, inputs } }] });
  }
  planDiff(reset(63, 0), 4095);
  planDiff(reset(63, 1), 4096);
  expect(() => reset(63, 2)).toThrowError(expect.objectContaining({ code: "LimitExceeded" }));
  expect(() => reset(65, 0)).toThrowError(expect.objectContaining({ code: "LimitExceeded" }));
}, 30_000);
