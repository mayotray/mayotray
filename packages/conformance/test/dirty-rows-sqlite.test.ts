import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { canonical, createDurableHost, type Revision } from "@mayotray/host";
import { createBrainPort, createSheetKit, diffRows, type Edit, type MutationDiff, type Snapshot } from "@mayotray/sheet";
import { expect, it, vi } from "vitest";
import { SqliteStorage, type SqliteBackend } from "@mayotray/cloudflare";

const tier = "tier0_calc";
const build = "dirty-rows-fixture";
const doc = "dirty-rows";
const actor = "benchmark";
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const wasm = new WebAssembly.Module(readFileSync(new URL(import.meta.resolve(`@mayotray/sheet/wasm/${tier}.wasm`))));

function openSqlite(path: string) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
  const statements = new Map<string, StatementSync>();
  const work = { liveReads: 0, liveDeletes: 0, liveInserts: 0, liveScans: 0 };
  const backend: SqliteBackend = {
    sql: {
      exec<T>(query: string, ...bindings: (ArrayBuffer | string | number | null)[]) {
        if (query.startsWith("SELECT part, part_count, body FROM live")) work.liveReads++;
        if (query.startsWith("SELECT relation, key, part, part_count, body FROM live")) work.liveScans++;
        if (query.startsWith("DELETE FROM live")) work.liveDeletes++;
        if (query.startsWith("INSERT INTO live")) work.liveInserts++;
        let statement = statements.get(query);
        if (!statement) {
          statement = db.prepare(query);
          statements.set(query, statement);
        }
        return statement.all(...bindings.map(value =>
          value instanceof ArrayBuffer ? new Uint8Array(value) : value))
          .map(row => row.body instanceof Uint8Array ? { ...row, body: row.body.slice().buffer } : row) as T[];
      },
    },
    transactionSync<T>(callback: () => T) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = callback();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { storage: new SqliteStorage(backend), work, close: () => { if (db.isOpen) db.close(); } };
}

const sha = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const set = (row: number, input: string, col = 1): Edit => ({ op: "set", sheetId: 1, row, col, input });

it.each([1_000, 10_000])("keeps real Brain receipts and cold SQLite replay exact after sparse edits of %i cells", async size => {
  const dir = mkdtempSync(join(tmpdir(), "mayotray-dirty-rows-"));
  const path = join(dir, "doc.db");
  let sqlite = openSqlite(path);
  try {
    const kit = createSheetKit(wasm);
    const seed = kit.init({ names: [], ctx }).state;
    seed.cells = Array.from({ length: size }, (_, i) => ({
      sheetId: 1, row: i + 1, col: 1, anchor: null,
      ...(i + 1 === size
        ? { kind: "formula", input: "=A1+1", value: ["number", "4000000000000000"] }
        : { kind: "literal", input: "1", value: ["number", "3ff0000000000000"] }),
    }));
    function projectPatch({ before, state, diff }: { before: Snapshot; state: Snapshot; diff: MutationDiff }) {
      const id = ({ sheetId, row, col }: { sheetId: number; row: number; col: number }) => `${sheetId}:${row}:${col}`;
      const touched = new Set([...diff.changedInputs, ...diff.recomputedDependents].map(id));
      const dirty = (snapshot: Snapshot) => kit.toRows({
        ...snapshot, sheets: [], names: [], spills: [], cells: snapshot.cells.filter(cell => touched.has(id(cell))),
      });
      return diffRows(dirty(before), dirty(state));
    }
    const projected = vi.fn(kit.toRows);
    const dirtyProjection = vi.fn(projectPatch);
    const initial = { ...kit, init: () => ({ state: seed }), toRows: projected, projectPatch: dirtyProjection };
    const open = (ports = kit) => createDurableHost({
      doc, actor, engine: seed.engine, tier, build, kit: ports, brain: createBrainPort(wasm), storage: sqlite.storage,
      sampleContext: () => ctx, authorize: () => true,
    });
    const host = open(initial);
    const warmLoads = vi.spyOn(sqlite.storage, "load");
    let expectedState: Snapshot = seed;
    let revision: Revision = { engine: seed.engine, tx: "0", digest: sha(seed) };
    expect(await host.create({ requestId: "genesis" })).toBe(canonical({
      ok: true, value: { ...revision, changes: null, counts: { changedInputs: 0, recomputedDependents: 0 }, truncated: false },
    }));
    const commands = [
      { requestId: "sparse", baseTx: "0", edits: [set(1, "3"), set(2, ""), set(2, "17", 2)] },
      { requestId: "same-value", baseTx: "1", edits: [set(size, "=1+A1")], diffLimit: 0 },
    ];
    dirtyProjection.mockReturnValueOnce([]);
    const beforeRefusal = { ...sqlite.work };
    await expect(host.apply(commands[0]!)).rejects.toMatchObject({ code: "EngineProtocol" });
    expect(sqlite.work).toEqual(beforeRefusal);
    expect(await host.head()).toEqual(revision);
    const receipts: string[] = [];
    const timings: number[] = [];
    for (const [i, command] of commands.entries()) {
      const { requestId, ...input } = command;
      const { state, diff } = kit.apply({ baseTx: input.baseTx, edits: input.edits, state: expectedState, ctx });
      const patch = diffRows(kit.toRows(expectedState), kit.toRows(state));
      expect(patch).toHaveLength(i === 0 ? 5 : 2);
      const next = { engine: state.engine, tx: state.tx, digest: sha(state) };
      const counts = { changedInputs: diff.changedInputs.length, recomputedDependents: diff.recomputedDependents.length };
      const truncated = input.diffLimit !== undefined && counts.changedInputs + counts.recomputedDependents > input.diffLimit;
      const expected = canonical({
        ok: true, value: { ...next, changes: truncated ? null : diff, counts, truncated },
      });
      const before = { ...sqlite.work };
      const start = performance.now();
      const result = await host.apply(command);
      timings.push(performance.now() - start);
      expect(result).toBe(expected);
      expect(sqlite.work).toStrictEqual({
        liveReads: before.liveReads + patch.length,
        liveDeletes: before.liveDeletes + patch.filter(row => row.before !== null).length,
        liveInserts: before.liveInserts + patch.filter(row => row.after !== null).length,
        liveScans: before.liveScans,
      });
      expect(await sqlite.storage.range(doc, revision.tx, next.tx)).toStrictEqual([{
        base: revision, revision: next, build, tier, context: canonical(ctx),
        operation: canonical({ op: "apply", edits: input.edits }), diff: canonical(diff), patch,
      }]);
      expect(await sqlite.storage.receipt(doc, requestId)).toStrictEqual({
        requestId, fingerprint: sha({ doc, actor, engine: seed.engine, method: "apply", input }), tx: next.tx, result: expected,
      });
      revision = next;
      expectedState = state;
      receipts.push(expected);
    }
    expect(warmLoads.mock.calls).toEqual([[doc, "0"], [doc, "0"]]);
    expect(projected).toHaveBeenCalledExactlyOnceWith(seed);
    sqlite.close();
    sqlite = openSqlite(path);
    const cold = open();
    const coldLoads = vi.spyOn(sqlite.storage, "load");
    const writes = vi.spyOn(sqlite.storage, "commit");
    for (const [i, command] of commands.entries()) expect(await cold.apply(command)).toBe(receipts[i]);
    expect(coldLoads).not.toHaveBeenCalled();
    const start = performance.now();
    const reopened = await cold.read();
    const replay = performance.now() - start;
    expect(reopened.revision).toStrictEqual(revision);
    expect(canonical(reopened.state)).toBe(canonical(expectedState));
    expect(coldLoads).toHaveBeenCalledExactlyOnceWith(doc, revision.tx);
    expect(canonical((await cold.read({ at: "0" })).state)).toBe(canonical(seed));
    reopened.state.cells.length = 0;
    reopened.revision.digest = "0".repeat(64);
    const head = await cold.read();
    expect(head.revision).toStrictEqual(revision);
    expect(canonical(head.state)).toBe(canonical(expectedState));
    expect(coldLoads.mock.calls).toStrictEqual([[doc, revision.tx], [doc, "0"]]);
    expect(writes).not.toHaveBeenCalled();
    console.info(`${size} cells: warm edits ${timings.map(time => time.toFixed(2)).join(", ")} ms; cold replay ${replay.toFixed(2)} ms`);
  } finally {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
