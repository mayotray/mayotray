import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonical, run } from "@mayotray/host";
import { createReconcile } from "@mayotray/reconcile";
import { loadReconcileWasm } from "@mayotray/reconcile/node";
import { bank, ctx, exact, tolerance, verify } from "../test/pools.mjs";

const previous = process.argv[2];
const module = new WebAssembly.Module(previous ? readFileSync(previous) : loadReconcileWasm());
const kit = createReconcile({ wasm: module });
const root = kit.init({ ctx }).state;
const add = items => ({ op: "addItems", items });
const auto = (...rules) => ({ op: "autoMatch", rules });
const apply = (state, ...edits) => ({ op: "apply", baseTx: state.tx, ctx, state, edits });
const pool = items => kit.addItems({ state: root, ctx, baseTx: "0", items }).state;

function measure(name, request, n, m, oldLimit) {
  const frame = Buffer.from(canonical({ v: 1, ...request }));
  const expected = Buffer.from(run(module, frame));
  const reply = JSON.parse(expected);
  if (previous && oldLimit) {
    assert.equal(reply.code, "LimitExceeded");
    assert.equal(reply.details.reason, oldLimit);
  } else {
    assert.equal(reply.ok, true);
    if (request.op === "apply") verify(kit, reply.value, n, m);
    else {
      assert.equal(reply.value.proposals.length, n);
      assert.deepEqual(reply.value.exceptions, []);
    }
  }
  const guest = new WebAssembly.Instance(module).exports;
  guest.__wasm_call_ctors();
  const src = guest.blood_alloc(frame.length, 16);
  const dst = guest.blood_alloc(expected.length, 16);
  Buffer.from(guest.memory.buffer, src, frame.length).set(frame);
  const times = [];
  for (let i = 0; i < 36; i++) {
    const start = process.hrtime.bigint();
    const size = guest.mayotray_run(src, frame.length, dst, expected.length);
    const elapsed = process.hrtime.bigint() - start;
    assert.equal(size, expected.length);
    assert.ok(Buffer.from(guest.memory.buffer, dst, size).equals(expected));
    if (i >= 5) times.push(Number(elapsed) / 1e6);
  }
  times.sort((a, b) => a - b);
  console.log(name, JSON.stringify({ p50Ms: times[15], p95Ms: times[29], pages: guest.memory.buffer.byteLength / 65536,
    inputBytes: frame.length, outputBytes: expected.length, result: reply.ok ? n : reply.details }));
  guest.blood_free(dst, expected.length);
  guest.blood_free(src, frame.length);
}

for (const [n, m] of [[500, 540], [1000, 1080], [2000, 2096], [2048, 2048]]) {
  measure(`${n}x${m}-auto`, apply(pool(bank(n, m)), auto(exact)), n, m);
}
const misses = pool(bank(2048, 2048, "USD", "", true));
for (const rules of [[exact], [tolerance], [exact, tolerance]]) {
  measure(`2048x2048-miss-${rules.map(rule => rule.id).join("+")}`, { op: "proposeMatches", state: misses, rules },
    rules.includes(tolerance) ? 2048 : 0, 2048, rules.length === 2 ? "pairs" : undefined);
}
const shards = [...bank(1000, 1100, "USD", "U"), ...bank(1000, 1100, "EUR", "E")];
measure("2000x2200-combined", apply(root, add(shards), auto(exact)), 2000, 2200, "items");
measure("5000x5400-exact", apply(root, add(bank(5000, 5400)), auto(exact)), 5000, 5400, "items");
for (const [n, m] of [[2000, 2200], [5000, 5400]]) {
  measure(`${n}x${m}-miss-ref+weak`, apply(root, add(bank(n, m, "USD", "", true)), auto(exact, tolerance)), n, m, "items");
}
