import { DurableObject } from "cloudflare:workers";
import { canonical, parseCanonical } from "@mayotray/host";
import { SqliteStorage } from "cloudflare-host";
import { assertRpcSurface, storageMethods } from "./rpc-surface.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class StoredDocument extends DurableObject {
  fault = null;
  instance = crypto.randomUUID();
  rowsWritten = 0;
  adapter = new SqliteStorage({
    sql: { exec: (query, ...bindings) => {
      if (this.fault === "duringCommit" && query.startsWith("INSERT INTO head")) {
        this.fault = null;
        this.ctx.storage.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?)", "schema_version", 1);
      }
      const cursor = this.ctx.storage.sql.exec(query, ...bindings);
      this.rowsWritten += cursor.rowsWritten;
      return cursor;
    } },
    transactionSync: fn => this.ctx.storage.transactionSync(fn),
  });

  identity() { return this.instance; }
  inject(fault) { this.fault = fault; }
  head(doc) { return this.adapter.head(doc); }
  historyIdentity(doc) { return this.adapter.historyIdentity(doc); }
  floor(doc) { return this.adapter.floor(doc); }
  receipt(doc, id) { return this.adapter.receipt(doc, id); }
  load(doc, tx) { return this.adapter.load(doc, tx); }
  range(doc, after, through, includeCommit) { return this.adapter.range(doc, after, through, includeCommit); }
  compact(doc, floor, checkpoint, digest, options) { return this.adapter.compact(doc, floor, checkpoint, digest, options); }
  async commit(doc, proposal) {
    if (this.fault === "beforeCommit") {
      this.fault = null;
      throw new Error("Interrupted before transaction");
    }
    const decision = await this.adapter.commit(doc, proposal);
    if (this.fault === "afterCommit") {
      this.fault = null;
      await this.ctx.storage.sync();
      throw new Error("Lost reply after durable transaction");
    }
    return decision;
  }
  damage(doc, { kind, tx }) {
    const sql = this.ctx.storage.sql;
    const key = tx.padStart(20, "0");
    if (kind === "engine") {
      const { engine } = sql.exec("SELECT engine FROM head WHERE doc = ?", doc).one();
      sql.exec("UPDATE head SET engine = ? WHERE doc = ?", "mayotray.sheet/2", doc);
      return engine;
    }
    if (kind === "checkpoint") {
      const { body } = sql.exec("SELECT body FROM checkpoints WHERE doc = ? AND tx_key = ?", doc, key).one();
      const text = decoder.decode(body);
      const checkpoint = parseCanonical(text);
      checkpoint.rows[0].body = "{}";
      sql.exec("UPDATE checkpoints SET body = ? WHERE doc = ? AND tx_key = ?", encoder.encode(canonical(checkpoint)).buffer, doc, key);
      return text;
    }
    const { body } = sql.exec("SELECT body FROM journal WHERE doc = ? AND tx_key = ?", doc, key).one();
    const text = decoder.decode(body);
    if (kind === "gap") {
      sql.exec("DELETE FROM journal WHERE doc = ? AND tx_key = ?", doc, key);
      return text;
    }
    const entry = parseCanonical(text);
    if (kind === "beforeImage") entry.patch[0].before = "{}";
    if (kind === "revisionDigest") {
      entry.revision.digest = "0".repeat(64);
      sql.exec("UPDATE head SET digest = ? WHERE doc = ? AND tx_key = ?", entry.revision.digest, doc, key);
    }
    sql.exec("UPDATE journal SET body = ? WHERE doc = ? AND tx_key = ?", encoder.encode(canonical(entry)).buffer, doc, key);
    return text;
  }
  restore(doc, { kind, tx }, text) {
    const sql = this.ctx.storage.sql;
    const key = tx.padStart(20, "0");
    const body = encoder.encode(text).buffer;
    if (kind === "engine") {
      sql.exec("UPDATE head SET engine = ? WHERE doc = ?", text, doc);
    } else if (kind === "checkpoint") {
      sql.exec("UPDATE checkpoints SET body = ? WHERE doc = ? AND tx_key = ?", body, doc, key);
    } else {
      sql.exec("INSERT OR REPLACE INTO journal (doc, tx_key, part, part_count, body) VALUES (?, ?, ?, ?, ?)", doc, key, 0, 1, body);
      if (kind === "revisionDigest") {
        sql.exec("UPDATE head SET digest = ? WHERE doc = ? AND tx_key = ?", parseCanonical(text).revision.digest, doc, key);
      }
    }
  }
}

assertRpcSurface(StoredDocument, storageMethods);
