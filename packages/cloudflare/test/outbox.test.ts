import { canonical, HostError } from "@mayotray/host";
import type { Proposal, Revision, StorageAdapter } from "@mayotray/host";
import { loadLinkWasm } from "@mayotray/link/node";
import { expect, it, vi } from "vitest";
import { createWasmLinkPort, SqliteSearchIndex, SqliteStorage, transaction } from "../src/index.js";
import type { LinkDelivery, SqliteBackend } from "../src/index.js";
import { drainOutbox, receiveFrozenDelivery, SqliteLinkOutbox } from "../src/outbox.js";
import type { PlannedDelivery } from "../src/outbox.js";
import { nodeSqlite } from "./node-sqlite.js";

const base = { tx: "1", digest: "a".repeat(64), engine: "test/1" };
const delivery: PlannedDelivery = {
  sourceDoc: "board", sourceRev: base, targetDoc: "rollup", targetBase: base, requestId: "link_title_1",
  action: "deliver", linkId: "title", command: canonical({ requestId: "link_title_1", baseTx: base.tx, edits: [] }),
};
const targetRev = { ...base, tx: "2", digest: "b".repeat(64) };
const resultAt = (revision: Revision) => canonical({ ok: true, value: {
  ...revision, changes: null, counts: { changedInputs: 1, recomputedDependents: 0 }, truncated: true,
} });
const receipt = { requestId: delivery.requestId, fingerprint: "c".repeat(64), tx: targetRev.tx, result: resultAt(targetRev) };

it("guards the full base at commit even if the target changes after the preflight", async () => {
  let head: Revision = base;
  const storage: StorageAdapter = {
    head: async () => head,
    receipt: async () => null,
    load: async () => null,
    range: async () => [],
    commit: vi.fn<StorageAdapter["commit"]>(async () => ({ kind: "committed", receipt })),
  };
  await expect(receiveFrozenDelivery(delivery, storage, async (command, guarded) => {
    expect(command).toBe(delivery.command);
    head = { ...base, digest: "c".repeat(64) };
    const proposal: Proposal = {
      entry: { base: head, revision: { ...head, tx: "2" }, build: "test", tier: "test",
        operation: "{}", context: "null", patch: [], diff: null },
      receipt,
    };
    expect(await guarded.commit(delivery.targetDoc, proposal)).toEqual({ kind: "conflict", head });
    throw new HostError("Conflict");
  })).resolves.toEqual({ kind: "conflict", head: { ...base, digest: "c".repeat(64) } });
  expect(storage.commit).not.toHaveBeenCalled();
});

it("does not allow the guarded adapter to compact a different document", async () => {
  const compact = vi.fn<NonNullable<StorageAdapter["compact"]>>();
  const storage: StorageAdapter = {
    head: async () => base,
    floor: async () => "0",
    receipt: async () => receipt,
    load: async () => null,
    range: async () => [],
    compact,
    commit: vi.fn<StorageAdapter["commit"]>(),
  };
  await expect(receiveFrozenDelivery(delivery, storage, async (_, guarded) => {
    await guarded.compact!("another-doc", "0", { revision: base, rows: [] }, "a".repeat(64));
    return receipt.result;
  })).rejects.toMatchObject({ code: "InvalidDelivery" });
  expect(compact).not.toHaveBeenCalled();
});

it("does not acknowledge a receipt for another delivery or send later work past a conflict", async () => {
  const other = { ...delivery, requestId: "link_title_2" };
  const source = { pending: async () => [delivery, other], acknowledge: vi.fn() };
  await expect(drainOutbox(source, async () => ({
    kind: "applied", receipt: { ...receipt, targetRev, requestId: other.requestId },
  }))).rejects.toMatchObject({ code: "InvalidDeliveryReceipt" });
  expect(source.acknowledge).not.toHaveBeenCalled();
  const send = vi.fn(() => ({ kind: "conflict" as const, head: base }));
  await expect(drainOutbox(source, send)).resolves.toEqual({ acknowledged: 0, blocked: { delivery, head: base } });
  expect(send).toHaveBeenCalledExactlyOnceWith(delivery);
  expect(source.acknowledge).not.toHaveBeenCalled();
});

const link = createWasmLinkPort({ wasm: loadLinkWasm() });
const element = { sheetCell: { sheetId: 1, row: 1, col: 1 } };
const chunk = 256 * 1024;

function openOutbox(backend: SqliteBackend) {
  const outbox = new SqliteLinkOutbox(backend, link);
  for (const id of ["first", "second"]) {
    outbox.addLink({
      id, enabled: true, mode: "push", transform: "",
      source: { doc: "board", element }, target: { doc: id, element },
    });
  }
  return outbox;
}

function freeze({ requestId }: LinkDelivery) {
  return { targetBase: base, command: canonical({ requestId, baseTx: base.tx, text: "🥚".repeat(150_000) }) };
}

function failSecond() {
  let calls = 0;
  return (planned: LinkDelivery) => {
    if (++calls === 2) throw new Error("freeze failed");
    return freeze(planned);
  };
}

const stored = "SELECT (SELECT count(*) FROM mayotray_link_outbox) AS envelopes, (SELECT count(*) FROM mayotray_link_command) AS chunks";
const nothing = { envelopes: 0, chunks: 0 };

it("atomically replaces a pending envelope and all its command chunks without advancing the cursor", () => {
  const { db, backend } = nodeSqlite();
  let failWrite = false;
  const storage: SqliteBackend = {
    ...backend, sql: {
      exec<T extends Record<string, ArrayBuffer | string | number | null>>(query: string, ...bindings: (ArrayBuffer | string | number | null)[]) {
        if (failWrite && query.startsWith("INSERT INTO mayotray_link_command")) throw new Error("command write failed");
        return backend.sql.exec<T>(query, ...bindings);
      },
    },
  };
  const outbox = openOutbox(storage);
  const input = { changes: [{ element }], freeze };
  const [first, other] = outbox.stage("board", base, input);
  const requestId = first!.requestId;
  const command = (targetBase: Revision, id = requestId) => ({
    targetBase, command: canonical({ requestId: id, baseTx: targetBase.tx, edits: [] }),
  });
  const registry = outbox.registry("board");
  expect(() => outbox.rebase("other-board", requestId, command(targetRev))).toThrow(expect.objectContaining({ code: "UnknownDelivery" }));
  for (const prior of [base, { ...base, tx: "0" }, { ...targetRev, engine: "another/1" }]) {
    expect(() => outbox.rebase("board", requestId, command(prior))).toThrow(expect.objectContaining({ code: "DeliveryMismatch" }));
  }
  expect(() => outbox.rebase("board", requestId, command(targetRev, "wrong"))).toThrow(expect.objectContaining({ code: "InvalidDelivery" }));
  failWrite = true;
  expect(() => outbox.rebase("board", requestId, command(targetRev))).toThrow("command write failed");
  expect(outbox.pending("board")).toEqual([first, other]);
  failWrite = false;
  const revised = outbox.rebase("board", requestId, command(targetRev));
  expect(revised).toEqual({ ...first, ...command(targetRev) });
  const reopened = new SqliteLinkOutbox(backend, link);
  expect(reopened.pending("board")).toEqual([revised, other]);
  expect(reopened.stage("board", base, { ...input, freeze: vi.fn(() => { throw new Error("already frozen"); }) }))
    .toEqual([revised, other]);
  expect(reopened.registry("board")).toEqual(registry);
  const applied = { ...targetRev, tx: "3", digest: "e".repeat(64) };
  expect(reopened.acknowledge("board", { ...receipt, requestId, tx: applied.tx, result: resultAt(applied) })).toBe("acknowledged");
  expect(() => reopened.rebase("board", requestId, command(applied))).toThrow(expect.objectContaining({ code: "DeliveryMismatch" }));
  expect(reopened.pending("board")).toEqual([other]);
  db.close();
});

it("refuses unknown, missing, gapped and overlapping observations without advancing a Link", () => {
  const { db, backend } = nodeSqlite();
  const outbox = openOutbox(backend);
  const start = { linkId: "first", sourceRev: { ...base, tx: "0" }, changes: [] };

  expect(() => outbox.ackObserved("other", start)).toThrow(expect.objectContaining({ code: "UnknownLink" }));
  outbox.ackObserved("board", start);
  const original = outbox.registry("board");
  const next = { ...start, sourceRev: base };
  for (const input of [
    { ...next, changes: undefined }, { ...next, changes: null }, { ...next, gap: true },
    { ...next, changes: [{ element }] }, { ...next, sourceRev: { ...base, tx: "2" } },
  ]) {
    expect(() => outbox.ackObserved("board", input as typeof next)).toThrow(expect.objectContaining({ code: "InvalidRequest" }));
    expect(outbox.registry("board")).toEqual(original);
  }

  outbox.stage("board", base, { gap: true, freeze });
  expect(() => outbox.ackObserved("board", next)).toThrow(expect.objectContaining({ code: "InvalidRequest" }));
  expect(outbox.registry("board")).toEqual(original);
  expect(outbox.pending("board").map(delivery => delivery.linkId)).toEqual(["first", "second"]);
  db.close();
});

it("requires a target revision for new acknowledgments and rejects disagreeing duplicate receipts", () => {
  const { db, backend } = nodeSqlite();
  const outbox = openOutbox(backend);
  const [first, second] = outbox.stage("board", base, { changes: [{ element }], freeze });
  const reply = { ...receipt, requestId: first!.requestId };
  const otherRevision = { ...targetRev, digest: "d".repeat(64) };

  for (const invalid of [
    { ...reply, result: "{}" },
    { ...reply, result: resultAt({ ...targetRev, tx: "3" }) },
    { ...reply, result: resultAt({ ...targetRev, engine: "other/1" }) },
    { ...reply, targetRev: otherRevision },
  ]) {
    expect(() => outbox.acknowledge("board", invalid)).toThrow(expect.objectContaining({ code: "InvalidDeliveryReceipt" }));
    expect(outbox.pending("board")).toEqual([first, second]);
  }

  expect(outbox.acknowledge("board", reply)).toBe("acknowledged");
  expect(outbox.acknowledge("board", { ...reply, targetRev })).toBe("duplicate");
  expect(() => outbox.acknowledge("board", { ...reply, result: resultAt(otherRevision) }))
    .toThrow(expect.objectContaining({ code: "DeliveryReceiptMismatch" }));
  expect(outbox.registry("board").cursors).toMatchObject([{ lastApplied: { targetTx: targetRev.tx, targetRev } }]);

  const legacy = { ...receipt, requestId: second!.requestId };
  db.prepare("UPDATE mayotray_link_outbox SET receipt = ? WHERE request_id = ?")
    .run(canonical({ tx: legacy.tx, fingerprint: legacy.fingerprint }), legacy.requestId);
  expect(outbox.acknowledge("board", legacy)).toBe("duplicate");
  db.close();
});

it("joins registration, acknowledgment and search rebuilds to the projecting commit", async () => {
  const { db, backend } = nodeSqlite();
  const proposal: Proposal = {
    entry: { base: null, revision: { ...base, tx: "0" }, build: "test", tier: "test",
      operation: "{}", context: "{}", diff: null, patch: [{ relation: "cell", key: "1", before: null, after: "1" }] },
    receipt: { ...receipt, requestId: "create", tx: "0" },
    checkpoint: { revision: { ...base, tx: "0" }, rows: [{ relation: "cell", key: "1", body: "1" }] },
  };
  const projection = { element: () => element, text: () => "Café du Nord" };
  let abort = true;
  const storage = new SqliteStorage(backend, {
    project(doc, entry) {
      const outbox = openOutbox(backend);
      const [first] = outbox.stage(doc, entry.revision, { changes: [{ element }], freeze });
      expect(outbox.acknowledge(doc, { ...receipt, requestId: first!.requestId })).toBe("acknowledged");
      const search = new SqliteSearchIndex(backend, link, projection);
      search.rebuildSearchIndex(doc, storage);
      expect(search.search(doc, '"cafe du nord"')).toHaveLength(1);
      if (abort) throw new Error("abort projection");
    },
  });
  expect(() => transaction(backend, () => storage.commit("board", proposal))).toThrow("abort projection");
  expect(storage.readHead("board")).toBeNull();
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'mayotray_%'").all()).toEqual([]);
  abort = false;
  await expect(storage.commit("board", proposal)).resolves.toMatchObject({ kind: "committed" });
  expect(new SqliteLinkOutbox(backend, link).pending("board").map(item => item.linkId)).toEqual(["second"]);
  expect(new SqliteSearchIndex(backend, link, projection).search("board", "nor*")).toHaveLength(1);
  db.close();
});

it("stages every delivery or none when freezing, validating or writing the second one fails", () => {
  const { db, backend } = nodeSqlite();
  let commands = 0;
  let failAt = 0;
  const outbox = openOutbox({
    ...backend,
    sql: {
      exec<T extends Record<string, ArrayBuffer | string | number | null>>(query: string, ...bindings: (ArrayBuffer | string | number | null)[]) {
        if (query.startsWith("INSERT INTO mayotray_link_command") && ++commands === failAt) throw new Error("disk full");
        return backend.sql.exec<T>(query, ...bindings);
      },
    },
  });
  const changes = [{ element }];
  expect(() => outbox.stage("board", base, { changes, freeze: failSecond() })).toThrow("freeze failed");
  expect(db.prepare(stored).get()).toEqual(nothing);

  let calls = 0;
  expect(() => outbox.stage("board", base, { changes, freeze: planned =>
    ({ ...freeze(planned), ...(++calls === 2 && { command: canonical({ requestId: "other", baseTx: base.tx }) }) }),
  })).toThrow("InvalidDelivery");
  expect(db.prepare(stored).get()).toEqual(nothing);

  failAt = 5;
  expect(() => outbox.stage("board", base, { changes, freeze })).toThrow("disk full");
  expect(commands).toBe(failAt);
  expect(db.prepare(stored).get()).toEqual(nothing);

  const staged = outbox.stage("board", base, { changes, freeze });
  expect(staged.map(({ linkId }) => linkId)).toEqual(["first", "second"]);
  expect(outbox.pending("board")).toEqual(staged);
  expect(outbox.stage("board", base, { changes, freeze: () => { throw new Error("refrozen"); } })).toEqual(staged);
  db.close();
});

it("joins the source commit so a failed stage rolls back the rows, receipt and head", async () => {
  const { db, backend } = nodeSqlite();
  const outbox = openOutbox(backend);
  const proposal: Proposal = {
    entry: { base: null, revision: { ...base, tx: "0" }, build: "test", tier: "test",
      operation: "{}", context: "{}", diff: null, patch: [{ relation: "cell", key: "1", before: null, after: "1" }] },
    receipt: { ...receipt, requestId: "create", tx: "0" },
    checkpoint: { revision: { ...base, tx: "0" }, rows: [{ relation: "cell", key: "1", body: "1" }] },
  };
  const project = (freeze: (planned: LinkDelivery) => { targetBase: Revision; command: string }) => new SqliteStorage(backend, {
    project(doc, entry) { outbox.stage(doc, entry.revision, { changes: [{ element }], freeze }); },
  });
  const failing = project(failSecond());
  await expect(failing.commit("board", proposal)).rejects.toThrow("freeze failed");
  expect(db.prepare(stored).get()).toEqual(nothing);
  expect(failing.readHead("board")).toBeNull();
  expect(failing.readRows("board")).toEqual([]);
  expect(await failing.receipt("board", "create")).toBeNull();
  await expect(project(freeze).commit("board", proposal)).resolves.toMatchObject({ kind: "committed" });
  expect(outbox.pending("board")).toHaveLength(2);
  db.close();
});

it.each([
  ["a missing last chunk", "DELETE FROM mayotray_link_command WHERE id = 1 AND part = 2"],
  ["a missing first chunk", "DELETE FROM mayotray_link_command WHERE id = 1 AND part = 0"],
  ["no chunks", "DELETE FROM mayotray_link_command WHERE id = 1"],
  ["a wrong chunk count", "UPDATE mayotray_link_command SET part_count = 4 WHERE id = 1 AND part = 1"],
  ["a truncated middle chunk", "UPDATE mayotray_link_command SET body = substr(body, 1, 8) WHERE id = 1 AND part = 1"],
  ["a truncated last chunk", "UPDATE mayotray_link_command SET body = substr(body, 1, 8) WHERE id = 1 AND part = 2"],
  ["invalid UTF-8", "UPDATE mayotray_link_command SET body = x'ff' WHERE id = 1 AND part = 2"],
  ["another delivery's command", `UPDATE mayotray_link_command AS target SET body =
    (SELECT body FROM mayotray_link_command WHERE id = 2 AND part = target.part) WHERE id = 1`],
  ["a corrupt envelope", "UPDATE mayotray_link_outbox SET envelope = '{' WHERE id = 1"],
])("reports CorruptOutbox for %s", (_, damage) => {
  const { db, backend } = nodeSqlite();
  const outbox = openOutbox(backend);
  const input = { changes: [{ element }], freeze };
  outbox.stage("board", base, input);
  expect(db.prepare("SELECT part, part_count, length(body) AS bytes FROM mayotray_link_command WHERE id = 1").all())
    .toMatchObject([{ part: 0, part_count: 3, bytes: chunk }, { part: 1, part_count: 3, bytes: chunk }, { part: 2, part_count: 3 }]);
  expect(db.prepare(damage).run().changes).toBeGreaterThan(0);
  for (const read of [() => outbox.pending("board"), () => outbox.stage("board", base, input)]) {
    expect(read).toThrow(expect.objectContaining({ name: "HostError", code: "CorruptOutbox" }));
  }
  db.close();
});

it("counts the chunks of commands staged before part_count without hiding their gaps", () => {
  const { db, backend } = nodeSqlite();
  const staged = openOutbox(backend).stage("board", base, { changes: [{ element }], freeze });
  db.exec(`
    ALTER TABLE mayotray_link_command RENAME TO counted;
    CREATE TABLE mayotray_link_command (
      id INTEGER NOT NULL REFERENCES mayotray_link_outbox(id) ON DELETE CASCADE,
      part INTEGER NOT NULL, body BLOB NOT NULL CHECK (length(body) BETWEEN 1 AND 262144),
      PRIMARY KEY (id, part)
    ) STRICT, WITHOUT ROWID;
    INSERT INTO mayotray_link_command SELECT id, part, body FROM counted;
    DROP TABLE counted;
    DELETE FROM mayotray_link_command WHERE id = 2 AND part = 1;
  `);
  const outbox = new SqliteLinkOutbox(backend, link);
  expect(outbox.pending("board", 1)).toEqual(staged.slice(0, 1));
  expect(() => outbox.pending("board")).toThrow("CorruptOutbox");
  expect(new SqliteLinkOutbox(backend, link).pending("board", 1)).toEqual(staged.slice(0, 1));
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE '%uncounted%'").all()).toEqual([]);
  db.close();
});
