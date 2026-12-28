import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createDurableEmulate, createEmulate, stripeBlueprint, stripeSeed } from "@mayotray/emulate";
import { loadEmulateWasm } from "@mayotray/emulate/node";
import { canonical, compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink, linkWasmUrl } from "@mayotray/link";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";

const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const post = (path, key, body = []) => ({ op: "request", request: { service: "stripe", method: "POST", path, body,
  headers: [{ key: "authorization", value: "Bearer mock-stripe" }, { key: "idempotency-key", value: key }] } });
const id = { key: "id", value: { kind: "text", value: "inv1" } };
const create = post("/v1/payment_intents", "create", [id, { key: "amount", value: { kind: "i64Decimal", value: "5400" } },
  { key: "currency", value: { kind: "text", value: "USD" } }]);
const confirm = post("/v1/payment_intents/inv1/confirm", "confirm");
const refund = post("/v1/refunds", "refund", [id]);

export async function emulate(run, save) {
  const wasm = compileBuild(loadEmulateWasm());
  const sdk = createEmulate({ wasm });
  const host = createDurableEmulate({ wasm, store: {
    doc: "payments", actor: "cli", brain: createBrain({ wasm: loadBrainWasm() }),
    storage: new MemoryStorage(), requireBuild: true, sampleContext: () => ctx, authorize: () => true,
  } });
  await host.create({ requestId: "init", names: [{ blueprint: stripeBlueprint, seed: stripeSeed }] });
  await host.apply({ requestId: "create", baseTx: "0", edits: [create] });
  const pending = await host.snapshot();
  const paid = sdk.preview({ state: pending.state, ctx, edits: [confirm] });
  assert.equal(paid.events[0].type, "invoice.paid");
  await host.apply({ requestId: "confirm", baseTx: "1", edits: [confirm] });
  const { state } = await host.snapshot();
  assert.deepEqual(state, paid.state);
  const start = await host.pin("0"), end = await host.pin();
  const proof = { members: [end], state: createLink(readFileSync(linkWasmUrl)).init() };
  const catalog = { branches: [], cuts: [{ name: "paid", proof }], tags: [{ name: "release", cut: "paid" }] };
  const catalogDigest = createHash("sha256").update(canonical(catalog)).digest("hex");
  const history = save("payments.slice", { slice: await host.slice("0"), catalog });
  const pins = save("payments.pins", { start, end, catalogDigest });
  const file = save("payments.json", state);
  const target = `event/stripe/${paid.events[0].id}`;
  for (const [verb, ...flags] of [
    ["inspect"], ["audit"], ["trace", "--target", target],
    ["impact", "--target", "input/stripe/price"], ["preview", "--set", canonical(refund)],
  ]) {
    const result = run([verb, file, ...flags], "");
    assert.equal(result.digest, end.stateDigest);
    for (const at of [`rev:${end.tx}`, "cut:paid", "tag:release"]) {
      assert.deepEqual(run([verb, history, "--at", at, "--pins", pins, "--kind", "emulate", ...flags], ""), result);
    }
    if (verb === "inspect") {
      const { tx, ...counts } = sdk.inspect({ state });
      assert.equal(tx, end.tx);
      assert.deepEqual(result.counts, { ...counts, total: 0 });
      assert.ok(!canonical(result).includes("mock-stripe"));
    } else if (verb === "audit") {
      assert.deepEqual(result.items, sdk.audit({ state }));
    } else if (verb === "trace") {
      assert.deepEqual(result.items, sdk.trace({ state, target }).map(trace => ({ trace })));
    } else if (verb === "impact") {
      const { routes, collections, subscriptions, selectors } = sdk.impact({ state, target: "input/stripe/price" });
      assert.ok(routes.length > 0);
      assert.deepEqual(result.items, [
        ...routes.map(route => ({ route })), ...collections.map(collection => ({ collection })),
        ...subscriptions.map(subscription => ({ subscription })), ...selectors.map(selector => ({ selector })),
      ]);
    } else {
      const candidate = sdk.preview({ state, ctx, edits: [refund] });
      assert.equal(candidate.events[0].type, "charge.refunded");
      assert.deepEqual(result.items, [{ response: candidate.response },
        ...candidate.events.map(event => ({ event })), ...candidate.trace.map(trace => ({ trace }))]);
      assert.deepEqual(result.diff, candidate.diff);
      assert.deepEqual(result.audit.items, candidate.audit);
    }
  }
  assert.deepEqual(run(["trace", "-", "--target", canonical(refund)], state).items,
    sdk.trace({ state, ctx, edit: refund }).map(trace => ({ trace })));
  const cached = run(["preview", "-", "--set", canonical(confirm), "--limit", "1"], state);
  assert.deepEqual(cached.items, [{ response: paid.response }]);
  assert.equal(cached.diff.tx, end.tx);
  assert.equal(cached.audit.digest, end.stateDigest);
  const denied = { ...refund, request: { ...refund.request, headers: refund.request.headers.slice(1) } };
  const rejected = run(["preview", "-", "--set", canonical(denied)], state, 2);
  assert.ok(rejected.items[0].response.status >= 400);
  assert.equal(rejected.diff.tx, end.tx);
  assert.equal(rejected.audit.digest, end.stateDigest);
  const hidden = run(["preview", "-", "--set", canonical(denied), "--skip", "256"], state, 2);
  assert.equal(hidden.items.length, 0);
  assert.ok(hidden.summary.includes(`HTTP ${rejected.items[0].response.status}`));
  const fail = { op: "recordDelivery", service: "stripe", deliveryId: paid.events[0].deliveries[0],
    result: { success: false, status: 503 } };
  const failed = sdk.preview({ state, ctx, edits: [fail] });
  assert.equal(failed.audit[0].code, "FailedDelivery");
  assert.deepEqual(run(["preview", "-", "--set", canonical(fail)], state, 2).audit.items, failed.audit);
  const skipped = run(["audit", "-", "--skip", "256"], failed.state, 2);
  assert.equal(skipped.omitted, failed.audit.length);
  assert.equal(skipped.counts.findings, failed.audit.length);
  run(["preview", "-", "--set", canonical({ edits: [confirm, refund] })], state, 2);
  run(["preview", "-", "--set", '{"op":"unknown"}'], state, 2);
  run(["preview", "-", "--set", "{"], state, 1);
  run(["inspect", "-", "--kind", "pipeline"], state, 1);
}
