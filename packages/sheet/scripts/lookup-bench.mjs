import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonical } from "@mayotray/host";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const encode = request => new TextEncoder().encode(canonical({ v: 1, ...request }));
const cells = [];
function set(row, col, input) {
  cells.push({ sheetId: 1, row, col, input, anchor: null, value: ["blank"],
    kind: input.startsWith("=") ? "formula" : "literal" });
}
for (let row = 1; row <= 1000; row++) {
  set(row, 1, String(row));
  set(row, 2, String(row % 23));
}
for (let row = 1; row <= 100; row++) {
  const key = 1001 - row;
  set(row, 3, '=SUMIF(A1:A1000,">900",B1:B1000)');
  set(row, 4, '=COUNTIF(A1:A1000,">900")');
  set(row, 5, `=MATCH(${key},A1:A1000,0)`);
  set(row, 6, `=VLOOKUP(${key},A1:B1000,2,FALSE)`);
  set(row, 7, `=XLOOKUP(${key},A1:A1000,B1:B1000)`);
  set(row, 8, `=INDEX(B1:B1000,E${row})`);
}

function engine(path) {
  const module = new WebAssembly.Module(readFileSync(path));
  const guest = new WebAssembly.Instance(module).exports;
  guest.__wasm_call_ctors();
  const init = encode({ op: "init", ctx, names: [] });
  const capacity = 1024 * 1024;
  const input = guest.blood_alloc(capacity, 16);
  const output = guest.blood_alloc(capacity, 16);
  const view = (ptr, n) => new Uint8Array(guest.memory.buffer, ptr, n);
  function invoke(request) {
    assert(request.length <= capacity);
    view(input, request.length).set(request);
    const start = performance.now();
    const size = guest.mayotray_sheet_run(input, request.length, output, capacity);
    const elapsed = performance.now() - start;
    assert(size > 0 && size <= capacity);
    return { elapsed, bytes: view(output, size) };
  }
  const { state } = JSON.parse(new TextDecoder().decode(invoke(init).bytes)).value;
  state.cells = cells.sort((a, b) => a.row - b.row || a.col - b.col);
  const edits = [{ op: "set", sheetId: 1, row: 1000, col: 2, input: "42" }];
  const apply = encode({ op: "apply", state, ctx, baseTx: "0", edits });
  const samples = [];
  let warmPages;
  return {
    run() {
      const { elapsed, bytes } = invoke(apply);
      if (!samples.length) {
        const reply = JSON.parse(new TextDecoder().decode(bytes));
        assert.equal(reply.ok, true, reply.code);
        assert.equal(reply.value.state.cells.length, cells.length);
        assert(reply.value.state.cells.every(cell => cell.value[0] === "number"));
      }
      samples.push(elapsed);
      if (samples.length === 5) warmPages = guest.memory.buffer.byteLength / 65536;
      return createHash("sha256").update(bytes).digest("hex");
    },
    result() {
      const medianMs = samples.slice(5).sort((a, b) => a - b)[7];
      const peakPages = guest.memory.buffer.byteLength / 65536;
      assert.equal(peakPages, warmPages, "linear memory grew after warmup");
      return { path, medianMs, peakPages };
    },
  };
}

const engines = process.argv.slice(2).map(engine);
assert(engines.length, "pass one or more tier3_full.wasm paths");
let digest;
for (let i = 0; i < 20; i++) {
  for (const candidate of engines) {
    const hash = candidate.run();
    digest ??= hash;
    assert.equal(hash, digest);
  }
}
const results = engines.map(candidate => candidate.result());
console.log({ digest, results, speedup: results[0].medianMs / results.at(-1).medianMs });
