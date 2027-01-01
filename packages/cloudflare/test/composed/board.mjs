import { DurableObject } from "cloudflare:workers";
import { createWasmLinkPort, SqliteStorage, transaction } from "@mayotray/cloudflare";
import { SqliteLinkOutbox, receiveFrozenDelivery } from "@mayotray/cloudflare/outbox";
import { committedPatch, verifiedCatchUp } from "@mayotray/cloudflare/realtime";
import { SqliteSearchIndex } from "@mayotray/cloudflare/search";
import { canonical, parseCanonical } from "@mayotray/host";
import { createBrainPort, createWorkbook } from "@mayotray/sheet";
import linkModule from "./link.wasm";
import sheetModule from "./sheet.wasm";
import { context, key } from "./model.mjs";
import { assertRpcSurface } from "../workerd/rpc-surface.mjs";

const element = ({ relation, key }) => {
  if (relation !== "cell") return null;
  const [sheetId, row, col] = parseCanonical(key);
  return { sheetCell: { sheetId, row, col } };
};
const text = ({ body }) => {
  const [kind, value] = parseCanonical(body).value;
  return kind === "text" ? value : null;
};

export class Board extends DurableObject {
  boot = crypto.randomUUID();
  counts = { commits: 0, loads: 0, samples: 0, catchUpVerifications: 0 };
  link = createWasmLinkPort(linkModule);
  sql = new SqliteStorage(this.ctx.storage);
  outbox = new SqliteLinkOutbox(this.ctx.storage, this.link);
  index = new SqliteSearchIndex(this.ctx.storage, this.link, { element, text });

  identity() { return this.boot; }
  activity() { return this.counts; }
  head(doc) { return this.sql.readHead(doc); }
  state(doc) { return { head: this.head(doc), rows: this.sql.readRows(doc) }; }
  floor(doc) { return this.sql.floor(doc); }
  range(doc, after, through) { return this.sql.range(doc, after, through); }
  async compactHead(doc) {
    const { head: revision, rows } = this.state(doc);
    const [entry] = await this.sql.range(doc, String(BigInt(revision.tx) - 1n), revision.tx, true);
    await this.sql.compact(doc, await this.sql.floor(doc), { revision, rows }, entry.commit.commitDigest);
  }
  receipt(doc, id) { return this.sql.receipt(doc, id); }
  pending(doc, limit) { return this.outbox.pending(doc, limit); }
  acknowledge(doc, receipt) { return this.outbox.acknowledge(doc, receipt); }
  rebase(doc, id, next) { return this.outbox.rebase(doc, id, next); }
  observe(doc, input) { this.outbox.ackObserved(doc, input); return this.cursor(doc); }
  cut(doc, members) { return this.link.checkCut({ state: this.outbox.registry(doc), members }); }
  register(spec) { this.outbox.addLink(spec); }
  cursor(doc) { return this.outbox.registry(doc).cursors; }
  lag(doc) { return this.outbox.staleTargets(doc, this.head(doc)); }
  search(doc, query) { return this.index.search(doc, query); }
  image(doc) { return this.index.logicalImage(doc); }
  rebuild(doc) { this.index.rebuildSearchIndex(doc, this.sql); return this.image(doc); }
  damageSearch(doc) {
    this.ctx.storage.sql.exec(`UPDATE mayotray_search_fts SET text = 'corrupted projection'
      WHERE rowid IN (SELECT id FROM mayotray_search_keys WHERE doc = ?)`, doc);
  }

  #freeze(doc, targetBase, { requestId, link }) {
    const cellKey = key(link.source.element.sheetCell);
    const cell = this.sql.readRows(doc).find(row => row.relation === "cell" && row.key === cellKey);
    const value = cell ? text(cell) : null;
    return {
      targetBase,
      command: canonical({
        requestId, baseTx: targetBase.tx, ctx: context,
        edits: [{ op: "set", ...link.target.element.sheetCell, input: value === null ? "" : `'${value}` }],
      }),
    };
  }

  gap(doc, targetBase) {
    return transaction(this.ctx.storage, () => this.outbox.stage(doc, this.sql.readHead(doc), {
      gap: true, freeze: delivery => this.#freeze(doc, targetBase, delivery),
    }));
  }

  #workbook(doc, options = {}, onCommit = () => {}) {
    const storage = new SqliteStorage(this.ctx.storage, {
      project: (doc, entry) => {
        this.index.projectCommit(doc, entry);
        if (options.targetBase && !options.skipLink) {
          const changes = entry.patch.flatMap(row => {
            const ref = element(row);
            return ref ? [{ element: ref }] : [];
          });
          this.outbox.stage(doc, entry.revision, { changes, freeze: delivery => this.#freeze(doc, options.targetBase, delivery) });
        }
        if (options.observe?.length) {
          const diff = parseCanonical(entry.diff);
          const changes = [...diff.changedInputs, ...diff.recomputedDependents]
            .map(({ sheetId, row, col }) => ({ element: { sheetCell: { sheetId, row, col } } }));
          for (const linkId of options.observe) this.outbox.ackObserved(doc, { linkId, sourceRev: entry.revision, changes });
        }
        if (options.constraint) {
          this.ctx.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('schema_version', 1)");
        }
      },
    });
    return {
      storage: {
        head: key => storage.head(key),
        floor: key => storage.floor(key),
        receipt: (key, id) => storage.receipt(key, id),
        load: (key, tx) => { this.counts.loads++; return storage.load(key, tx); },
        range: (key, after, through, includeCommit) => storage.range(key, after, through, includeCommit),
        compact: (key, floor, checkpoint, digest) => storage.compact(key, floor, checkpoint, digest),
        commit: async (key, proposal) => {
          this.counts.commits++;
          const decision = await storage.commit(key, proposal);
          onCommit(committedPatch(proposal.entry, decision));
          return decision;
        },
      },
      open: storage => createWorkbook({
        module: sheetModule, storage, doc, actor: "canvas-board",
        sampleContext: () => { this.counts.samples++; return context; },
      }),
    };
  }

  async mutate(doc, method, command, options, barrier) {
    if (!["create", "apply", "revertTo"].includes(method)) throw new Error("Unknown mutation");
    let patch = null;
    const { storage, open } = this.#workbook(doc, options, value => { patch = value; });
    const result = await open(storage)[method](command);
    if (barrier) await this.#holdAfterCommit(barrier);
    return { result, patch };
  }

  async receive(delivery, barrier) {
    const { storage, open } = this.#workbook(delivery.targetDoc);
    const result = await receiveFrozenDelivery(delivery, storage,
      (command, guarded) => open(guarded).apply(parseCanonical(command)));
    if (barrier) await this.#holdAfterCommit(barrier);
    return result;
  }

  async #holdAfterCommit(barrier) {
    await this.ctx.storage.sync();
    await barrier.committed();
    await scheduler.wait(30_000);
  }

  catchUp(doc, after, limit) {
    const brain = createBrainPort(sheetModule);
    return verifiedCatchUp(this.sql, { verify: input => {
      this.counts.catchUpVerifications++;
      return brain.verify(input);
    } }, doc, after, limit);
  }
}

assertRpcSurface(Board, [
  "identity", "activity", "head", "state", "receipt", "pending", "acknowledge", "observe", "cut", "register", "cursor", "lag",
  "search", "image", "rebuild", "damageSearch", "gap", "mutate", "receive", "catchUp",
  "floor", "range", "compactHead", "rebase",
]);
