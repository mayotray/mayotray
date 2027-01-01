import { DurableObject } from "cloudflare:workers";
import { canonical, createDurableHost, parseCanonical, registerPrebuiltModule } from "@mayotray/host";
import { runStorageAdapterSuite } from "@mayotray/host/testing";
import { createBrainPort, createSheetKit, createWorkbook } from "@mayotray/sheet";
import { receiveFrozenDelivery, routedStorage } from "cloudflare-host";
import { StoredDocument } from "./stored-document.mjs";
import { assertRpcSurface, storageMethods } from "./rpc-surface.mjs";
import { address, context, equal, expectReject, number, set, source, twice } from "./sheet-vectors.mjs";
import table from "./tier1_table.wasm";
import full from "./tier3_full.wasm";

export class SheetDocument extends StoredDocument {
  book;
  pendingLoss = false;
  counts = { sheetCalls: 0, commits: 0, loads: 0, samples: 0, reused: 0 };

  #workbook(doc) {
    if (this.book) return this.book;
    const kit = createSheetKit(table);
    const brain = createBrainPort(table);
    const plan = brain.plan;
    brain.plan = input => {
      const result = plan(input);
      if (result.action === "reuse") this.counts.reused++;
      return result;
    };
    for (const operation of ["init", "validate", "read", "integrity", "apply", "transition", "fork"]) {
      const call = kit[operation];
      kit[operation] = input => {
        this.counts.sheetCalls++;
        return call(input);
      };
    }
    const host = createDurableHost({
      kit, brain, doc, actor: "sheet-facet", authorize: () => true,
      engine: "mayotray.sheet/1", tier: "tier1_table", build: "packaged-sheet-facet",
      sampleContext: () => { this.counts.samples++; return context; },
      storage: {
        head: key => this.head(key),
        historyIdentity: key => this.historyIdentity(key),
        floor: key => this.floor(key),
        receipt: (key, id) => {
          if (this.pendingLoss) throw new Error("Receipt lookup unavailable after loss");
          return this.receipt(key, id);
        },
        load: (key, at) => { this.counts.loads++; return this.load(key, at); },
        range: (key, after, through, includeCommit) => this.range(key, after, through, includeCommit),
        compact: (key, floor, checkpoint, digest) => this.compact(key, floor, checkpoint, digest),
        commit: async (key, proposal) => {
          this.counts.commits++;
          const lost = this.fault === "afterCommit";
          try {
            return await this.commit(key, proposal);
          } catch (error) {
            this.pendingLoss = lost;
            throw error;
          }
        },
      },
    });
    this.book = { host, kit };
    return this.book;
  }

  info() { return createSheetKit(table).info(); }
  create(doc, input) { return this.#workbook(doc).host.create(input); }
  edit(doc, input) { return this.#workbook(doc).host.apply(input); }
  async interruptedEdit(doc, input) {
    try {
      await this.edit(doc, input);
    } catch (error) {
      if (error.code === "CommitUnknown") return { code: error.code, details: error.details };
      throw error;
    }
    throw new Error("Expected the edit reply to be lost");
  }
  snapshot(doc, at) { return this.#workbook(doc).host.read(at === undefined ? {} : { at }); }
  async cells(doc, range) {
    const { state } = await this.snapshot(doc);
    return this.#workbook(doc).kit.read({ ...range, state });
  }
  async cycles(doc) {
    const { state } = await this.snapshot(doc);
    return this.#workbook(doc).kit.integrity({ state });
  }
  activity() { return { ...this.counts, rowsWritten: this.rowsWritten }; }
  diskImage(doc) {
    const inspect = query => this.ctx.storage.sql.exec(query, doc).toArray();
    return canonical([
      inspect("SELECT * FROM head WHERE doc = ?"),
      inspect("SELECT relation, key, part, part_count, hex(body) AS body FROM live WHERE doc = ? ORDER BY relation, key, part"),
      inspect("SELECT tx_key, part, part_count, hex(body) AS body FROM journal WHERE doc = ? ORDER BY tx_key, part"),
      inspect("SELECT tx_key, part, part_count, hex(body) AS body FROM checkpoints WHERE doc = ? ORDER BY tx_key, part"),
      inspect("SELECT request_id, fingerprint, part, part_count, hex(body) AS body FROM receipts WHERE doc = ? ORDER BY request_id, part"),
    ]);
  }
}

function facetStorage(supervisor, scope, seen = new Set()) {
  return routedStorage(doc => {
    seen.add(doc);
    const call = (method, ...args) => supervisor.invoke(scope, doc, method, args);
    return {
      head: () => call("head"),
      historyIdentity: () => call("historyIdentity"),
      floor: () => call("floor"),
      receipt: (_, id) => call("receipt", id),
      load: (_, at) => call("load", at),
      range: (_, after, through, includeCommit) => call("range", after, through, includeCommit),
      supportsReceiptPruning: true,
      compact: (_, floor, checkpoint, digest, options) => call("compact", floor, checkpoint, digest, options),
      commit: (_, proposal) => call("commit", proposal),
    };
  }, { supportsReceiptPruning: true });
}

export class AdapterSuiteRunner extends DurableObject {
  async runPinnedRetention(supervisor, digest, bytes) {
    const scope = crypto.randomUUID();
    const storage = facetStorage(supervisor, scope);
    const books = (doc, storage, requireBuild) => createWorkbook({
      doc, storage, module: requireBuild ? full : table, requireBuild, sampleContext: () => context,
    });
    const delivery = async (doc, input) => {
      const targetBase = await storage.head(doc);
      const command = { requestId: "mirror", baseTx: targetBase.tx, edits: [set(1, input)] };
      return { targetDoc: doc, targetBase, requestId: command.requestId, command: canonical(command) };
    };

    const legacy = `${source}/legacy`;
    await books(legacy, storage, false).create({ requestId: "create" });
    await receiveFrozenDelivery(await delivery(legacy, "1"), storage, async (command, guarded) => {
      const result = await books(legacy, guarded, false).apply(parseCanonical(command));
      equal((await guarded.range(legacy, "0", "1"))[0].commit === undefined, true);
      equal((await guarded.range(legacy, "0", "1", true))[0].commit.header.buildDigest, null);
      return result;
    });

    const pinnedModule = await registerPrebuiltModule(full, { digest, readBytes: () => bytes });
    equal(pinnedModule === full, true);
    const doc = `${source}/pinned`;
    await books(doc, storage, true).create({ requestId: "create" });
    const identity = await storage.historyIdentity(doc);
    const pending = await delivery(doc, "2");
    const archive = new Map();
    const store = {
      put: async (key, value) => { archive.set(key, value); },
      get: async key => archive.get(key) ?? null,
    };
    const applied = await receiveFrozenDelivery(pending, storage, async (command, guarded) => {
      equal(await guarded.floor(doc), "0");
      const workbook = books(doc, guarded, true);
      const result = await workbook.apply(parseCanonical(command));
      const end = await workbook.pin();
      equal(end.buildDigest, digest);
      equal((await workbook.slice("0", "1", end)).end, end);
      const { key } = await workbook.seal("1", store);
      const archivedDigest = await crypto.subtle.digest("SHA-256", archive.get(key).builds[digest]);
      equal(new Uint8Array(archivedDigest).toHex(), digest);
      equal(await workbook.compact("1", store, { pruneReceiptsBeforeTx: "1" }), end);
      equal(await guarded.floor(doc), "1");
      return result;
    });
    equal(applied.kind, "applied");
    await supervisor.evict(scope, doc);
    equal(await storage.historyIdentity(doc), identity);
    equal(await storage.floor(doc), "1");
    equal(await storage.receipt(doc, "create"), null);
    await expectReject(storage.range(doc, "0", "1", true), "BelowFloor");
    equal(await receiveFrozenDelivery(pending, storage, (command, guarded) =>
      books(doc, guarded, true).apply(parseCanonical(command))), applied);
  }

  async run(supervisor) {
    const a = input => set(1, input);
    const b = input => set(2, input);
    const change = (col, before, after, formulaHash) => ({ ...address(col), before, after, formulaHash });
    const cell = (col, input, kind, value) => ({ ...address(col), input, kind, value, anchor: null });
    const formulaHash = "7892bba477c149ba";
    try {
      await runStorageAdapterSuite(() => {
        const scope = crypto.randomUUID();
        const seen = new Set();
        function call(method, doc, ...args) {
          seen.add(doc);
          return supervisor.invoke(scope, doc, method, args);
        }
        const storage = () => facetStorage(supervisor, scope, seen);
        return {
          storage: storage(),
          async reopen() {
            for (const doc of seen) {
              const before = await supervisor.evict(scope, doc);
              const after = await call("identity", doc);
              if (before === after) throw new Error("Storage Facet did not restart");
            }
            return storage();
          },
          inject: fault => call("inject", source, fault),
          async corrupt(doc, fault) {
            const original = await call("damage", doc, fault);
            return () => call("restore", doc, fault, original);
          },
        };
      }, {
        createPorts() {
          const kit = createSheetKit(table);
          const { tier } = kit.info();
          equal(tier, "tier1_table");
          return { kit, brain: createBrainPort(table), tier, build: "packaged-sheet" };
        },
        a, b, invalid: { ...a("5"), row: 0 }, names: [{ name: "named", formula: "=1" }],
        setupInputs: [change(1, ["blank"], number(2), null), change(2, ["blank"], number(4), formulaHash)],
        changedInputs: [change(1, number(2), number(3), null)],
        recomputedDependents: [change(2, number(4), number(6), formulaHash)],
        cells: [cell(1, "3", "literal", number(3)), cell(2, twice, "formula", number(6))],
      });
    } catch (error) {
      throw new Error(`${error.message}: ${error.cause?.stack}`, { cause: error });
    }
  }
}

assertRpcSurface(SheetDocument, [
  ...storageMethods, "info", "create", "edit", "interruptedEdit", "snapshot", "cells", "cycles", "activity", "diskImage",
]);
assertRpcSurface(AdapterSuiteRunner, ["run", "runPinnedRetention"]);
