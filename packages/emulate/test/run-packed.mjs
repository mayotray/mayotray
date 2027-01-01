import { createBrain } from "@mayotray/brain";
import { canonical, compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { createDurableEmulate, emulateRef, emulateWasmUrl, selectEmulate, stripeBlueprint, stripeSeed } from "@mayotray/emulate";

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export async function runPacked(bytes) {
  const wasm = compileBuild(bytes.emulate);
  const link = createLink(bytes.link);
  const storage = new MemoryStorage();
  const ctx = { clockMs: "100", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const store = {
    storage, doc: "payments", actor: "tester", requireBuild: true, brain: createBrain({ wasm: bytes.brain }),
    authorize: () => true, sampleContext: () => ctx,
    sampleRecordedAtMs: () => ctx.clockMs,
  };
  const emulator = createDurableEmulate({ wasm, store });
  await emulator.create({ requestId: "init", names: [{ blueprint: stripeBlueprint, seed: stripeSeed }] });
  const start = await emulator.pin();
  const value = link.validateScalar({ kind: "i64Decimal", value: "9223372036854775807" });
  function post(path, key, body = []) {
    const headers = [{ key: "authorization", value: "Bearer mock-stripe" }, { key: "idempotency-key", value: key }];
    return { op: "request", request: { service: "stripe", method: "POST", path, body, headers } };
  }
  const create = post("/v1/payment_intents", "create", [
    { key: "amount", value }, { key: "currency", value: { kind: "text", value: "USD" } },
    { key: "id", value: { kind: "text", value: "inv1" } },
  ]);
  await emulator.apply({ requestId: "create", baseTx: "0", edits: [create] });
  const confirm = post("/v1/payment_intents/inv1/confirm", "confirm");
  const finish = { requestId: "confirm", baseTx: "1", edits: [confirm] };
  const preview = await emulator.preview({ ctx, edits: finish.edits });
  check(preview.response.status === 200 && preview.events[0]?.type === "invoice.paid", "Missing invoice");
  const receipt = await emulator.apply(finish);
  check(receipt === await emulator.apply(finish), "Receipt mismatch");
  const snapshot = await emulator.snapshot();
  check(canonical(snapshot.state) === canonical(preview.state), "Preview drift");
  const trace = await emulator.trace({ target: "route/stripe/confirm" });
  const changes = (await emulator.changesSince({ tx: "1" })).changes.flatMap(({ diff }) =>
    [...diff.changedInputs, ...diff.recomputedDependents]);
  const element = emulateRef("field", "stripe.invoices/inv1#amount");
  check(canonical(selectEmulate(snapshot.state, element)) === canonical(value), "Inexact amount");
  const registry = link.add(link.init(), {
    id: "invoice", source: { doc: store.doc, element },
    target: { doc: "books", element: { named: { namespace: "orders", key: "amount" } } },
    transform: "identity", enabled: true, mode: "push",
  });
  const plan = link.plan({ state: registry, sourceDoc: store.doc, sourceRev: snapshot.revision, changes });
  check(plan.deliveries.length === 1, "Expected one Link delivery");
  const end = await emulator.pin();
  const slice = await emulator.slice(start.tx, end.tx, end);
  const detached = createDurableEmulate({ wasm, store: { ...store, storage: new MemoryStorage(), authorize: () => false } });
  const replay = await detached.reexecute(slice, { start, end });
  check(canonical(replay) === canonical({ grade: "re-execute", ...snapshot }), "Detached replay mismatch");
  return canonical({
    preview, receipt, snapshot, trace, plan, slice, replay,
    storage: new TextDecoder().decode(storage.exportBytes()),
  });
}

if (import.meta.main) {
  const { default: assert } = await import("node:assert/strict");
  const { readFileSync } = await import("node:fs");
  const { loadBrainWasm } = await import("@mayotray/brain/node");
  const { loadLinkWasm } = await import("@mayotray/link/node");
  const { loadEmulateWasm } = await import("@mayotray/emulate/node");
  const emulate = loadEmulateWasm();
  assert.equal(import.meta.resolve("@mayotray/emulate/wasm/mayotray_emulate.wasm"), emulateWasmUrl.href);
  assert.deepEqual(emulate, readFileSync(emulateWasmUrl));
  const module = new WebAssembly.Module(emulate);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  assert.deepEqual(WebAssembly.Module.exports(module).map(item => item.name).sort(), [
    "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
  ]);
  process.stdout.write(await runPacked({ emulate, link: loadLinkWasm(), brain: loadBrainWasm() }));
}
