import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import {
  createWasmLinkPort, drainOutbox, receiveFrozenDelivery, SqliteLinkOutbox, SqliteStorage,
  type PlannedDelivery, type SqliteBackend,
} from "@mayotray/cloudflare";
import { canonical, compileBuild, parseCanonical, type SealedSlice, type StorageAdapter } from "@mayotray/host";
import { createWorkbook, type Edit, type Snapshot } from "@mayotray/sheet";
import { expect } from "vitest";

const sheet = compileBuild(readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm"))));
const link = new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/link/wasm/link.wasm"))));
const cell = { sheetId: 1, row: 1, col: 1 };
const element = { sheetCell: cell };
const source = "source";
const target = "target";
type Cut = "rollback" | "lost-reply";

const planted = process.env.PLANT_BUG === "1";

function open(path: string) {
  const db = new DatabaseSync(path);
  let cut: Cut | undefined;
  const backend: SqliteBackend = {
    sql: {
      exec<T>(query: string, ...bindings: (ArrayBuffer | string | number | null)[]) {
        const args = bindings.map(x => x instanceof ArrayBuffer ? new Uint8Array(x) : x);
        return db.prepare(query).all(...args).map(row =>
          row.body instanceof Uint8Array ? { ...row, body: row.body.slice().buffer } : row) as T[];
      },
    },
    transactionSync<T>(run: () => T) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = run();
        if (cut === "rollback" && !planted) throw new Error(cut);
        db.exec("COMMIT");
        if (cut === "lost-reply") throw new Error(cut);
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        if (cut) db.close();
        throw error;
      }
    },
  };
  const outbox = new SqliteLinkOutbox(backend, createWasmLinkPort(link));
  const storage: SqliteStorage = new SqliteStorage(backend, {
    project(doc, entry) {
      if (doc !== source || !entry.base) return;
      const targetBase = storage.readHead(target)!;
      const { edits } = parseCanonical(entry.operation) as { edits: Edit[] };
      outbox.stage(doc, entry.revision, {
        changes: [{ element }],
        freeze: ({ requestId }) => ({
          targetBase, command: canonical({ requestId, baseTx: targetBase.tx, edits }),
        }),
      });
    },
  });
  const book = (doc: string, adapter: StorageAdapter = storage) => createWorkbook({
    doc, storage: adapter, module: sheet, requireBuild: true,
    sampleContext: () => ({ clockMs: "0", seed: "7", timeZone: "UTC", tzVersion: "2026e" }),
  });
  const receive = (delivery: PlannedDelivery) => receiveFrozenDelivery(delivery, storage, (command, guarded) => {
    const workbook = book(target, guarded);
    return workbook.apply(parseCanonical(command) as Parameters<typeof workbook.apply>[0]);
  });
  return {
    storage, outbox, book, receive,
    interrupt(point: Cut) { cut = point; },
    close() { if (db.isOpen) db.close(); },
  };
}

const round = gen.record({
  input: gen.int({ min: -9, max: 9 }),
  cut: gen.constantFrom("rollback", "lost-reply"),
  compact: gen.constantFrom(source, target),
  drain: gen.bool(),
});

propTest("SQLite recovers interrupted writes and redelivers frozen commands across retention floors",
  { seed: 8137, maxRuns: 12, timeout: 30_000 },
  property(gen.array(round, { minLength: 1, maxLength: 4 }), async rounds => {
    const dir = mkdtempSync(join(tmpdir(), "mayotray-tear-"));
    const path = join(dir, "books.db");
    let client = open(path);
    function reopen() {
      client.close();
      client = open(path);
    }
    try {
      await client.book(source).create({ requestId: "create" });
      await client.book(target).create({ requestId: "create" });
      client.outbox.addLink({
        id: "mirror", source: { doc: source, element }, target: { doc: target, element },
        mode: "push", enabled: true, transform: "",
      });
      for (const [i, step] of rounds.entries()) {
        const baseTx = client.storage.readHead(source)!.tx;
        const edits: Edit[] = [{ ...cell, op: "set", input: `item-${i}-${step.input}` }];
        const command = { requestId: `write-${i}`, baseTx, edits };
        const before = readFileSync(path);
        client.interrupt(step.cut);
        await expect(client.book(source).apply(command), "evicted writer").rejects.toMatchObject({
          code: "CommitUnknown", cause: { message: step.cut },
        });
        if (step.cut === "rollback") expect(readFileSync(path).equals(before), "atomic file rollback").toBe(true);
        reopen();
        const saved = await client.storage.receipt(source, command.requestId);
        expect(saved !== null, "receipt durability").toBe(step.cut === "lost-reply");
        const [a, b] = await Promise.all([client.book(source).apply(command), client.book(source).apply(command)]);
        expect(a, "racing retries").toBe(b);
        if (saved) expect(a, "lost reply").toBe(saved.result);
        const head = client.storage.readHead(source)!;
        expect(head.tx, "single source write").toBe(String(Number(baseTx) + 1));
        const pending = client.outbox.pending(source);
        const delivery = pending.at(-1)!;
        expect(delivery.sourceRev, "staged revision").toEqual(head);
        const applied = await client.receive(delivery);
        expect(applied.kind, "first delivery").toBe("applied");
        reopen();
        expect(client.outbox.pending(source), "unacknowledged commands").toEqual(pending);

        const archive = new Map<string, SealedSlice<Snapshot>>();
        const store = {
          put: async (key: string, value: SealedSlice<Snapshot>) => { archive.set(key, value); },
          get: async (key: string) => archive.get(key) ?? null,
        };
        const book = client.book(step.compact);
        const { end } = await book.seal(head.tx, store);
        expect(await book.compact(head.tx, store), "verified floor").toEqual(end);
        reopen();
        expect(await client.storage.floor(step.compact), "durable floor").toBe(head.tx);
        await expect(client.storage.load(step.compact, baseTx), "pruned history").rejects.toMatchObject({ code: "BelowFloor" });
        const compacted = readFileSync(path);
        expect(await client.book(source).apply(command), "cold retry").toBe(a);
        expect(await client.receive(delivery), "cold redelivery").toEqual(applied);
        expect(readFileSync(path).equals(compacted), "read-only retries").toBe(true);
        expect(await client.book(target).snapshot(), "converged workbooks").toEqual(await client.book(source).snapshot());

        if (step.drain || i === rounds.length - 1) {
          const { outbox, receive } = client;
          const result = await drainOutbox({
            pending: limit => outbox.pending(source, limit),
            acknowledge: receipt => outbox.acknowledge(source, receipt),
          }, receive);
          expect(result, "redelivered backlog").toEqual({ acknowledged: pending.length, blocked: null });
          reopen();
          expect(client.outbox.pending(source), "durable acknowledgements").toEqual([]);
          expect(client.outbox.staleTargets(source, head), "caught-up cursor").toEqual([]);
          expect(client.storage.readHead(target), "no duplicate target writes").toEqual(head);
        }
      }
    } finally {
      client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }),
);
