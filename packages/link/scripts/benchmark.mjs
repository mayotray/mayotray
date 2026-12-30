import assert from "node:assert/strict";
import { canonical } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";

const link = createLink(loadLinkWasm());
const sourceDoc = "bank";
const sourceRev = { tx: "1", digest: "a".repeat(64), engine: "mayotray.reconcile/1" };
const targetRev = { tx: "1", digest: "b".repeat(64), engine: "mayotray.table/1" };
const named = (namespace, key) => ({ named: { namespace, key } });
const median = times => times.toSorted((a, b) => a - b)[Math.floor(times.length / 2)];

for (const count of [4096, 16_384, 40_962]) {
  const changes = Array.from({ length: count }, (_, i) => ({ element: named("mayotray.reconcile", `item/i${i}`) }));
  const specs = Array.from({ length: 1024 }, (_, i) => ({
    id: `x${i}`, enabled: true, mode: "push", transform: "",
    source: { doc: sourceDoc, element: changes[count - 1 - i].element },
    target: { doc: `table${i % 9}`, element: named("mayotray.table", `row/${i}`) },
  }));
  const state = link.add(link.init(), specs);
  const input = { state, sourceDoc, sourceRev, changes };
  const plans = [], batches = [], totals = [];
  let deliveries, next;
  for (let run = 0; run < 24; run++) {
    const start = performance.now();
    const plan = link.plan(input);
    const planned = performance.now();
    deliveries = plan.deliveries.map(({ link: { id }, requestId }) => ({
      linkId: id, sourceRev, outcome: { kind: "applied", targetTx: targetRev.tx, targetRev, requestId, mappingVersion: "1" },
    }));
    const recording = performance.now();
    next = link.recordDeliveries({ state, deliveries });
    const end = performance.now();
    assert.equal(next.cursors.length, specs.length);
    if (run >= 3) {
      plans.push(planned - start);
      batches.push(end - recording);
      totals.push(end - start);
    }
  }
  assert.deepEqual(link.plan({ ...input, state: next }).deliveries, []);
  const result = { changes: count, links: specs.length, registryBytes: Buffer.byteLength(canonical(next)),
    samples: totals.length, planP50Ms: median(plans), batchP50Ms: median(batches), combinedP50Ms: median(totals) };
  if (process.argv.includes("--serial") && count === 4096) {
    const start = performance.now();
    const serial = deliveries.reduce((state, item) => link.recordDelivery({ state, ...item }), state);
    result.serialMs = performance.now() - start;
    assert.equal(canonical(serial), canonical(next));
    result.speedup = result.serialMs / result.batchP50Ms;
  }
  console.log(result);
}
