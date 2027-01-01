import { createHash } from "node:crypto";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createDurableGraph } from "@mayotray/graph";
import { loadGraphWasm } from "@mayotray/graph/node";
import { createHistory } from "@mayotray/history";
import { loadHistoryWasm } from "@mayotray/history/node";
import {
  compileBuild, createDurableHost, createRecordHost, MemoryStorage,
  type AuthorizationContext, type OperationAuthorization, type SealedSlice, type SliceArchive, type StorageAdapter,
} from "@mayotray/host";
import { openSqliteDurableHost } from "@mayotray/host/sqlite";
import { createDurableLedger, createLedger, type Edit, type Snapshot } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { createLink, linkModel } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";

const wasm = compileBuild(loadLedgerWasm());
const brain = createBrain({ wasm: loadBrainWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const doc = "books";
type Policy = (input: OperationAuthorization) => boolean | Promise<boolean>;
const base = { doc, actor: "alex", brain, requireBuild: true, sampleContext: () => ctx, sampleRecordedAtMs: () => "0" };

const accounts: Edit[] = [
  { op: "createAccount", id: "cash", kind: "asset", currency: "USD" },
  { op: "createAccount", id: "sales", kind: "income", currency: "USD" },
];
const post = (id: string): Edit => ({ op: "post", id, date: "2026-01-02", lines: [
  { accountId: "cash", side: "debit", amount: "5", currency: "USD" },
  { accountId: "sales", side: "credit", amount: "5", currency: "USD" },
] });
const close: Edit = { op: "closePeriod", through: "2026-01-31" };
const setup = { requestId: "accounts", baseTx: "0", edits: accounts };
const sale = { requestId: "sale", baseTx: "1", edits: [post("s1")] };
const row = (namespace: string, key: unknown) => ({ doc, namespace, key: JSON.stringify(key) });
const forbidden = { code: "Forbidden" };

/** Record every check. Tests replace `policy` to change permissions between phases. */
function ledger(storage: StorageAdapter = new MemoryStorage(), options: {
  authorizationContext?: AuthorizationContext; archive?: SliceArchive<Snapshot>; doc?: string;
} = {}) {
  const seen: OperationAuthorization[] = [];
  const access: { policy: Policy } = { policy: () => true };
  const book = createDurableLedger({ wasm, store: { ...base, storage, ...options,
    authorizeOperation(input) { seen.push(structuredClone(input)); return access.policy(input); } } });
  return { book, seen, access, storage };
}

async function seeded(...args: Parameters<typeof ledger>) {
  const live = ledger(...args);
  await live.book.create({ requestId: "init" });
  await live.book.apply(setup);
  live.seen.length = 0;
  return live;
}

it("requires both hooks when both are set and refuses a host with neither", async () => {
  const verdicts = [() => true, () => false, () => { throw new Error("Policy offline"); }, () => 1 as never];
  for (const [i, authorize] of verdicts.entries()) {
    for (const [j, authorizeOperation] of verdicts.entries()) {
      const second = vi.fn(authorizeOperation);
      const store = { ...base, storage: new MemoryStorage(), authorize, authorizeOperation: second };
      const created = createDurableLedger({ wasm, store }).create({ requestId: "init" });
      if (i === 0 && j === 0) await created;
      else await expect(created).rejects.toMatchObject(forbidden);
      expect(second).toHaveBeenCalledTimes(i ? 0 : j ? 1 : 2);
      expect(await store.storage.head(doc) === null).toBe(i + j > 0);
    }
  }
  expect(() => createDurableLedger({ wasm, store: { ...base, storage: new MemoryStorage() } })).toThrow("InvalidRequest");
});

it("keeps the original calls and errors on a host with only authorize", async () => {
  const authorize = vi.fn(() => true);
  const book = createDurableLedger({ wasm, store: { ...base, storage: new MemoryStorage(), authorize } });
  await book.create({ requestId: "init" });
  await book.apply(setup);
  await book.apply(setup);
  await book.fork({ requestId: "copy", at: "1", target: "trial" });
  expect(authorize.mock.calls).toEqual([
    ["create", doc], ["apply", doc], ["apply", doc], ["fork", doc], ["fork", "trial"],
  ].map(([action, target]) => [{ actor: "alex", doc: target, action }]));
  const offline = new Error("Policy offline");
  authorize.mockImplementation(() => { throw offline; });
  await expect(book.head()).rejects.toBe(offline);
});

it("allows ledger posts while denying a period close, including in a mixed batch", async () => {
  const { book, access, seen } = await seeded();
  access.policy = ({ editOps }) => editOps.every(op => op === "post");
  await book.apply(sale);
  expect(seen.map(({ editOps }) => editOps)).toEqual([["post"], ["post"]]);
  const mixed = { requestId: "close", baseTx: "2", edits: [post("s2"), close, post("s3")] };
  await expect(book.apply(mixed)).rejects.toMatchObject(forbidden);
  expect(seen.at(-1)).toMatchObject({ phase: "request", editOps: ["post", "closePeriod"], engine: "mayotray.ledger/1" });
  // An edit without an operation must not slip through an allow-list.
  await expect(book.apply({ ...mixed, edits: [{ id: "x", date: "y" } as never] })).rejects.toMatchObject(forbidden);
  expect(seen.at(-1)!.editOps).toEqual(["unknown"]);
  expect((await book.head()).tx).toBe("2");
});

it("denies a row from the full patch even when the returned diff is truncated", async () => {
  const { book, access, seen, storage } = await seeded();
  const head = await book.pin();
  seen.length = 0;
  const commit = vi.spyOn(storage, "commit");
  access.policy = ({ resources }) => !resources.some(({ key }) => key === JSON.stringify("payroll"));
  const edits: Edit[] = ["bank", "payroll", "tax"].map(id => ({ op: "createAccount", id, kind: "asset", currency: "USD" }));
  const request = { requestId: "payroll", baseTx: "1", edits, diffLimit: 0 };
  await expect(book.apply(request)).rejects.toMatchObject(forbidden);
  expect(seen).toMatchObject([
    { phase: "request", scope: { kind: "document" }, resources: [{ doc }], base: null },
    { phase: "commit", scope: { kind: "listed", complete: true }, base: head },
  ]);
  expect(seen[1]!.resources).toEqual([row("account", "bank"), row("account", "payroll"), row("account", "tax"),
    { doc, namespace: "meta", key: "[]" }]);
  expect(commit).not.toHaveBeenCalled();
  expect((await book.head()).tx).toBe("1");
  expect(await storage.receipt(doc, request.requestId)).toBeNull();
  access.policy = () => true;
  await book.apply(request);
});

it("denies a queued write that was revoked after its request check", async () => {
  const storage = new MemoryStorage();
  const gate = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  let hold = false;
  const write = storage.commit.bind(storage);
  vi.spyOn(storage, "commit").mockImplementation(async (...args) => {
    if (hold) { held.resolve(); await gate.promise; }
    return write(...args);
  });
  const live = await seeded(storage);
  hold = true;
  const first = live.book.apply(sale);
  await held.promise;
  const second = live.book.apply({ requestId: "late", baseTx: "2", edits: [post("s2")] });
  const settled = expect(second).rejects.toMatchObject(forbidden);
  await vi.waitFor(() => expect(live.seen.map(({ phase }) => phase)).toEqual(["request", "commit", "request"]));
  live.access.policy = () => false;
  gate.resolve();
  await first;
  await settled;
  expect(live.seen).toHaveLength(4);
  expect(live.seen[3]).toMatchObject({ phase: "commit", editOps: ["post"] });
  expect((await storage.head(doc))?.tx).toBe("2");
  expect(await storage.receipt(doc, "late")).toBeNull();
});

it("rechecks a stored receipt with its original rows, base and digest", async () => {
  const seals = new Map<string, SealedSlice<Snapshot>>();
  const archive: SliceArchive<Snapshot> = {
    async put(key, value) { seals.set(key, value); },
    async get(key) { return seals.get(key) ?? null; },
  };
  const { book, access, seen, storage } = await seeded(new MemoryStorage(), { archive });
  const saved = await book.apply(sale);
  const [, original] = seen;
  const receiptDigest = createHash("sha256").update(saved).digest("hex");
  access.policy = ({ phase }) => phase === "request";
  await expect(book.apply(sale)).rejects.toMatchObject(forbidden);
  expect(seen.at(-1)).toEqual({ ...original, receiptDigest });
  await expect(book.create({ requestId: "init" })).rejects.toMatchObject(forbidden);
  expect(seen.at(-1)).toMatchObject({ action: "create", phase: "commit", base: null, resources: [{ namespace: "meta", key: "[]" }] });

  // A lost race or reply reaches the same receipt through storage.
  const receipt = vi.spyOn(storage, "receipt").mockResolvedValueOnce(null);
  const head = vi.spyOn(storage, "head").mockResolvedValueOnce((await storage.load(doc, "1"))!.at);
  access.policy = ({ receiptDigest }) => receiptDigest === undefined;
  await expect(book.apply(sale)).rejects.toMatchObject(forbidden);
  expect(seen.at(-1)).toMatchObject({ receiptDigest });
  receipt.mockRestore();
  head.mockRestore();

  access.policy = () => true;
  expect(await book.apply(sale)).toBe(saved);
  await book.sealAndCompactThrough("2");
  expect(await book.apply(sale)).toBe(saved);
  expect(seen.at(-1)).toMatchObject({ phase: "commit", base: null, receiptDigest,
    resources: [{ doc }], scope: { kind: "listed", complete: false } });
});

it("authorizes both ends of a fork at both phases and on retry", async () => {
  const { book, access, seen, storage } = await seeded();
  const fork = { requestId: "copy", at: "1", target: "trial" };
  const source = { doc, effects: ["read", "fork"], relatedDocs: [{ doc: "trial" }] };
  const target = { doc: "trial", effects: ["write", "fork"], relatedDocs: [{ doc }] };
  for (const [phase, denied] of [["request", doc], ["request", "trial"], ["commit", doc], ["commit", "trial"]]) {
    access.policy = input => input.phase !== phase || input.doc !== denied;
    await expect(book.fork(fork)).rejects.toMatchObject(forbidden);
    expect(await storage.head("trial")).toBeNull();
  }
  access.policy = () => true;
  seen.length = 0;
  const saved = await book.fork(fork);
  const pin = await book.pin("1");
  expect(seen.slice(0, 4)).toMatchObject([
    { ...source, phase: "request", base: null }, { ...target, phase: "request", base: null },
    { ...source, phase: "commit", base: pin, scope: { kind: "document" } },
    { ...target, phase: "commit", base: null, scope: { kind: "listed", complete: true } },
  ]);
  expect(seen[3]!.resources).toContainEqual({ ...row("account", "cash"), doc: "trial" });
  seen.length = 0;
  expect(await book.fork(fork)).toBe(saved);
  expect(seen.slice(2)).toMatchObject([{ ...source, base: pin }, { ...target, base: null }]);
  expect(seen.slice(2).every(({ receiptDigest }) => receiptDigest)).toBe(true);
  access.policy = input => input.phase !== "commit" || input.doc !== doc;
  await expect(book.fork(fork)).rejects.toMatchObject(forbidden);
});

it("derives revert effects and rows", async () => {
  const seen: OperationAuthorization[] = [];
  let policy: Policy = ({ effects }) => !effects.includes("revert");
  const graph = createDurableGraph({ wasm: loadGraphWasm(), store: { ...base, storage: new MemoryStorage(),
    authorizeOperation(input) { seen.push(input); return policy(input); } } });
  await graph.create({ requestId: "init" });
  await graph.apply({ requestId: "node", baseTx: "0", edits: [{ op: "addNode", node: { id: "aster", kind: "asset" } }] });
  const back = { requestId: "back", baseTx: "1", tx: "0" };
  await expect(graph.revertTo(back)).rejects.toMatchObject(forbidden);
  await expect(graph.undo({ requestId: "back", baseTx: "1" })).rejects.toMatchObject(forbidden);
  policy = ({ phase }) => phase === "request";
  await expect(graph.revertTo(back)).rejects.toMatchObject(forbidden);
  expect((await graph.pin()).tx).toBe("1");
  policy = () => true;
  const pin = await graph.pin();
  const saved = await graph.revertTo(back);
  const commit = seen.at(-1)!;
  expect(commit).toMatchObject({ action: "revertTo", phase: "commit", effects: ["write", "revert"], editOps: [],
    base: pin, scope: { kind: "listed", complete: true } });
  expect(commit.resources.some(({ key }) => key?.includes("aster"))).toBe(true);
  expect(await graph.revertTo(back)).toBe(saved);
  expect(seen.at(-1)).toEqual({ ...commit, receiptDigest: expect.any(String) });
});

it("derives effects for reads, seals and compaction", async () => {
  const seals = new Map<string, SealedSlice<Snapshot>>();
  const { book, access, seen } = await seeded(new MemoryStorage(), { archive: {
    async put(key, value) { seals.set(key, value); },
    async get(key) { return seals.get(key) ?? null; },
  } });
  await book.apply(sale);
  for (const [run, action, effect] of [
    [() => book.head(), "head", "read"], [() => book.read(), "read", "read"],
    [() => book.changesSince({ tx: "0" }), "changesSince", "read"],
    [() => book.seal("2"), "seal", "seal"], [() => book.compact("2"), "compact", "compact"],
  ] as const) {
    seen.length = 0;
    access.policy = () => false;
    await expect(run()).rejects.toMatchObject(forbidden);
    expect(seen).toMatchObject([{ action, effects: [effect], phase: "request", resources: [{ doc }],
      scope: { kind: "document" }, base: null }]);
    access.policy = () => true;
    await run();
  }
  expect((await book.historyBounds()).floor).toBe("2");
});

it.each([false, true])("rechecks compaction access after archive readback (seal windows: %s)", async (sealWindows) => {
  const seals = new Map<string, SealedSlice<Snapshot>>();
  const archive: SliceArchive<Snapshot> = {
    async put(key, value) { seals.set(key, value); },
    async get(key) { return seals.get(key) ?? null; },
  };
  const { book, access, seen, storage } = await seeded(new MemoryStorage(), { archive });
  const basePin = await book.pin("0");
  if (!sealWindows) await book.seal("1");
  const get = archive.get;
  vi.spyOn(archive, "get").mockImplementation(async key => {
    const value = await get(key);
    access.policy = () => false;
    return value;
  });
  seen.length = 0;
  const run = () => sealWindows ? book.sealAndCompactThrough("1") : book.compact("1");
  await expect(run()).rejects.toMatchObject(forbidden);
  expect(seen.filter(({ action }) => action === "compact")).toMatchObject([
    { phase: "request", base: null },
    { phase: "commit", base: basePin, effects: ["compact"], resources: [{ doc }], scope: { kind: "document" } },
  ]);
  expect(await storage.floor!(doc)).toBe("0");
  vi.mocked(archive.get).mockRestore();
  access.policy = () => true;
  await expect(run()).resolves.toMatchObject({ tx: "1" });
  expect(await storage.floor!(doc)).toBe("1");
});

it("keeps the original compaction authorization calls when only authorize is set", async () => {
  const seals = new Map<string, SealedSlice<Snapshot>>();
  let allowed = true;
  const archive: SliceArchive<Snapshot> = {
    async put(key, value) { seals.set(key, value); },
    async get(key) { allowed = false; return seals.get(key) ?? null; },
  };
  const authorize = vi.fn(() => allowed);
  const storage = new MemoryStorage();
  const book = createDurableLedger({ wasm, store: { ...base, storage, authorize, archive } });
  await book.create({ requestId: "init" });
  await book.apply(setup);
  await book.seal("1");
  allowed = true;
  authorize.mockClear();
  await expect(book.compact("1")).resolves.toMatchObject({ tx: "1" });
  expect(authorize.mock.calls).toEqual(["compact", "read"].map(action => [{ actor: "alex", doc, action }]));
  expect(await storage.floor(doc)).toBe("1");
});

it("rechecks History members with authorizeOperation before and after each archive read", async () => {
  const review = createHistory({ wasm: loadHistoryWasm() });
  const { book, access, seen } = await seeded();
  await review.tag("scope", "saved", [book]);
  const targets = new Map([[doc, "trial"]]);
  for (const run of [
    (name: string) => review.tag("scope", name, [book]),
    () => review.inspect("scope", "saved", [book]),
    () => review.forkWorkspace("scope", "saved", [book], targets),
  ]) {
    access.policy = () => false;
    await expect(run("entry")).rejects.toMatchObject(forbidden);
    access.policy = () => true;
    seen.length = 0;
    await run("counted");
    const checks = seen.length;
    expect(checks).toBeGreaterThan(1);
    let count = 0;
    access.policy = () => ++count < checks;
    await expect(run("revoked")).rejects.toMatchObject(forbidden);
    expect(count).toBe(checks);
  }
  expect(seen.filter(({ phase }) => phase === "commit").map(({ action, doc, relatedDocs }) => [action, doc, relatedDocs]))
    .toContainEqual(["fork", "trial", [{ doc }]]);
  access.policy = () => true;
  await expect(review.inspect("scope", "revoked", [book])).rejects.toThrow("UnknownTag");
});

it("refuses a write from a read-only tool without consulting either hook", async () => {
  const { storage } = await seeded();
  for (const mode of ["inspect", "read", "export"] as const) {
    const tool = { name: "ledger.report", mode };
    const bound = ledger(storage, { authorizationContext: { tool } });
    await expect(bound.book.apply(sale)).rejects.toMatchObject(forbidden);
    // A call cannot widen the mode bound to its handle.
    await expect(bound.book.apply(sale, { tool: { name: "ledger.post", mode: "mutate" } })).rejects.toMatchObject(forbidden);
    await expect(bound.book.compact("1")).rejects.toMatchObject(forbidden);
    expect(bound.seen).toEqual([]);
    await bound.book.read();
    expect(bound.seen).toMatchObject([{ action: "read", tool }]);
    const authorize = vi.fn(() => true);
    const original = createDurableLedger({ wasm, store: { ...base, storage, authorize } });
    await expect(original.apply(sale, { tool })).rejects.toMatchObject(forbidden);
    expect(authorize).not.toHaveBeenCalled();
  }
  expect((await storage.head(doc))?.tx).toBe("1");
});

it("passes trusted attribution to both phases without changing the request fingerprint", async () => {
  const host = { origin: "gateway", onBehalfOf: "casey" } as const;
  const { book, seen } = await seeded(new MemoryStorage(), { authorizationContext: host });
  const call = { origin: "tray" as const, tool: { name: "ledger.post", mode: "mutate" as const },
    relatedDocs: [{ doc: "orders", linkId: "l1" }] };
  const pending = book.apply(sale, call);
  call.relatedDocs[0]!.linkId = "changed";
  const saved = await pending;
  expect(seen).toMatchObject(["request", "commit"].map(phase => ({ ...call, phase, onBehalfOf: "casey",
    relatedDocs: [{ doc: "orders", linkId: "l1" }] })));
  expect(await book.apply(sale)).toBe(saved);
  expect(seen.at(-1)).toMatchObject({ origin: "gateway", tool: null });
  for (const invalid of [{ orgin: "tray" }, { origin: "client" }, { tool: { name: "x", mode: "write" } }, { onBehalfOf: "" },
    { relatedDocs: [{ linkId: "l1" }] }, { relatedDocs: [{ doc, link: "l1" }] }, null, [] ]) {
    await expect(book.apply(sale, invalid as never)).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(() => ledger(new MemoryStorage(), { authorizationContext: invalid as never })).toThrow("InvalidRequest");
  }
});

it("keeps prototype hooks on a durable, record and SQLite host", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "mayotray-authorize-"));
  const kit = createLedger({ wasm });
  class Store {
    readonly doc = doc;
    readonly actor = "alex";
    readonly brain = brain;
    readonly storage = new MemoryStorage();
    readonly path = join(dir.path, "books.sqlite");
    readonly kit = { ...kit, init: () => kit.init({ ctx }) };
    readonly engine = "mayotray.ledger/1";
    readonly tier = "full";
    readonly build = "test";
    readonly authorize = () => true;
    #calls = 0;
    get calls() { return this.#calls; }
    authorizeOperation({ phase }: OperationAuthorization) { this.#calls++; return phase === "request"; }
    sampleContext() { return ctx; }
  }
  const model = linkModel(createLink({ wasm: loadLinkWasm() }));
  for (const open of [
    (store: Store) => createDurableHost(store),
    (store: Store) => createRecordHost(store, model),
  ]) {
    const store = new Store();
    await expect(open(store).create({ requestId: "init" })).rejects.toMatchObject(forbidden);
    expect(store.calls).toBe(2);
    expect(await store.storage.head(doc)).toBeNull();
  }
  const store = new Store();
  using host = openSqliteDurableHost(store);
  await expect(host.create({ requestId: "init" })).rejects.toMatchObject(forbidden);
  expect(store.calls).toBe(2);
});
