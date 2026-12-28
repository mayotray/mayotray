import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { BacktestRunner, canonical, compileBuild, MemoryStorage, restoreSlice } from "@mayotray/host";
import type { SealedSlice } from "@mayotray/host";
import { createDurableEmulate, createEmulateKit, stripeBlueprint, stripeSeed } from "@mayotray/emulate";
import type { Edit, MutationDiff, Snapshot } from "@mayotray/emulate";
import { loadEmulateWasm } from "@mayotray/emulate/node";
import { expect, it } from "vitest";

const bytes = loadEmulateWasm();
const wasm = compileBuild(bytes);
const brain = createBrain({ wasm: loadBrainWasm() });
const ctx = { clockMs: "100", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const names = [{ blueprint: stripeBlueprint, seed: stripeSeed }];
const headers = (key: string) => [
  { key: "authorization", value: "Bearer mock-stripe" }, { key: "idempotency-key", value: key },
];
const create: Edit = {
  op: "request", request: {
    service: "stripe", method: "POST", path: "/v1/payment_intents", headers: headers("create"),
    body: [
      { key: "id", value: { kind: "text", value: "inv1" } },
      { key: "amount", value: { kind: "i64Decimal", value: "9007199254740993" } },
      { key: "currency", value: { kind: "text", value: "USD" } },
    ],
  },
};
const confirm: Edit = {
  op: "request", request: {
    service: "stripe", method: "POST", path: "/v1/payment_intents/inv1/confirm", headers: headers("confirm"),
  },
};

it("round-trips shuffled sparse relations and rejects missing, duplicate, orphaned and miskeyed history", () => {
  const kit = createEmulateKit({ wasm });
  expect(kit.init({ ctx }).state.blueprint.services).toEqual([]);
  expect(() => kit.init({ ctx, names: [...names, ...names] })).toThrow("InvalidRequest");
  const initial = kit.init({ ctx, names });
  const { state } = kit.apply({ ...initial, ctx, baseTx: "0", edits: [create] });
  const rows = kit.toRows(state).reverse();
  expect(kit.fromRows(rows)).toEqual(state);
  const intent = rows.find(row => row.relation === "collections")!;
  for (const corrupt of [
    [...rows, intent],
    rows.filter(row => row !== intent),
    [...rows, { ...intent, key: "[]" }],
    rows.map(row => row === intent ? { ...row, body: "{}" } : row),
    rows.map(row => row === intent ? { ...row, body: ` ${row.body}` } : row),
    rows.map(row => row === intent ? { ...row, body: canonical({ ...JSON.parse(row.body), key: "other" }) } : row),
  ]) {
    expect(() => kit.fromRows(corrupt)).toThrow("CorruptHistory");
  }
});

it("commits once, refuses HTTP no-ops and replays a pinned world across branch, reload, revert and compaction", async () => {
  let storage = new MemoryStorage();
  const records = new Map<string, SealedSlice<Snapshot>>();
  const archive = {
    async put(key: string, record: SealedSlice<Snapshot>) { records.set(key, record); },
    async get(key: string) { return records.get(key) ?? null; },
  };
  const options = (doc = "payments") => ({
    doc, actor: "tester", storage, brain, archive, requireBuild: true, authorize: () => true, sampleContext: () => ctx,
  });
  const open = (doc?: string) => createDurableEmulate({ wasm, store: options(doc) });
  const opaque = createDurableEmulate({ wasm: new WebAssembly.Module(bytes), store: options() });
  await expect(opaque.create({ requestId: "opaque" })).rejects.toMatchObject({ code: "BuildUnavailable" });
  const live = open();
  await live.create({ requestId: "init", names });
  const start = await live.pin();
  const launch = { requestId: "create", baseTx: "0", edits: [create], txMeta: { cause: "event" as const } };
  const receipt = await live.apply(launch);
  const intent = await live.snapshot();
  const before = storage.exportBytes();
  const cached = await live.preview({ ctx, edits: [create] });
  expect(cached.state).toEqual(intent.state);
  expect(cached.response.status).toBe(201);
  await expect(live.apply({ ...launch, baseTx: "1", requestId: "cached" }))
    .rejects.toMatchObject({ code: "NoChange", details: { response: cached.response } });
  const denied: Edit = { ...confirm, request: { ...confirm.request, headers: [] } };
  await expect(live.apply({ ...launch, baseTx: "1", requestId: "denied", edits: [denied] }))
    .rejects.toMatchObject({ code: "NoChange", details: { response: { status: 401 } } });
  const edits = [confirm];
  const preview = await live.preview({ ctx, edits });
  expect(preview.events[0]?.type).toBe("invoice.paid");
  expect(await live.trace({ ctx, edit: confirm })).toEqual(preview.trace);
  const branch = await live.branchAt(await live.head());
  expect((await branch.withEdits({ ctx, edits })).state).toEqual(preview.state);
  expect(storage.exportBytes()).toEqual(before);
  await live.apply({ baseTx: "1", requestId: "confirm", edits, txMeta: { cause: "event" } });
  const [entry] = await storage.range("payments", "1", "2");
  expect(entry?.patch.some(row => row.relation === "blueprint" || row.relation === "tokens")).toBe(false);
  expect(entry?.patch.filter(row => row.relation === "outbox").map(row => row.before)).toEqual([null]);
  storage = MemoryStorage.importBytes(storage.exportBytes());
  const cold = open();
  expect(await cold.apply(launch)).toBe(receipt);
  expect(await cold.snapshot({ at: "1" })).toEqual(intent);
  expect((await cold.snapshot()).state).toEqual(preview.state);
  expect((await cold.changesSince({ tx: "1" })).changes.map(item => item.diff)).toEqual([preview.diff]);
  expect(await cold.audit()).toEqual(preview.audit);
  expect(await cold.inspect()).toMatchObject({ tx: "2", rows: 2, pendingDeliveries: 1 });
  expect(await cold.impact({ target: "input/stripe/price" })).toEqual(
    cold.kit.impact({ state: preview.state, target: "input/stripe/price" }),
  );
  const completed = await cold.pin();
  const history = await cold.slice(start.tx, completed.tx, completed);
  const runner = await BacktestRunner.open<Snapshot, Edit, MutationDiff>(history, { start, end: completed }, () => cold.kit);
  expect(await runner.run(() => [])).toEqual({ grade: "re-decide", state: preview.state, tx: "2" });
  await cold.fork({ requestId: "copy", target: "copy", at: "1" });
  expect((await open("copy").snapshot()).state).toEqual({ ...intent.state, tx: "0" });
  await cold.revertTo({ requestId: "revert", baseTx: "2", tx: "1" });
  const reverted = await cold.snapshot();
  expect(reverted.state).toEqual({ ...intent.state, tx: "3" });
  const end = await cold.pin();
  const slice = await cold.slice(start.tx, end.tx, end);
  expect(await restoreSlice(slice, { start, end }, cold.kit)).toEqual({ grade: "restore", ...reverted });
  const resolved: string[] = [];
  const detached = createDurableEmulate({
    wasm, store: {
      ...options(), storage: new MemoryStorage(), authorize: () => false,
      resolveKit(digest) { resolved.push(digest); return cold.kit; },
    },
  });
  await expect(cold.compact("1")).rejects.toMatchObject({ code: "NotSealed" });
  const seal = await cold.seal("1");
  expect(records.get(seal.key)?.builds[end.buildDigest]).toEqual(new Uint8Array(bytes));
  await cold.compact("1");
  await expect(cold.snapshot({ at: "0" })).rejects.toMatchObject({ code: "BelowFloor" });
  expect(await detached.reexecute(slice, { start, end })).toEqual({ grade: "re-execute", ...reverted });
  expect(new Set(resolved)).toEqual(new Set([end.buildDigest]));
  const damaged = structuredClone(slice);
  damaged.tail[0]!.patch.pop();
  await expect(detached.reexecute(damaged, { start, end })).rejects.toMatchObject({ code: "CorruptHistory" });
});
