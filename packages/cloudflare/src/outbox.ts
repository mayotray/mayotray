import { canonical, HostError, parseCanonical } from "@mayotray/host";
import type { Doc, JsonText, Receipt, Revision, StorageAdapter } from "@mayotray/host";
import type { LinkChange, LinkDelivery, LinkPort, LinkRegistry, LinkSpec } from "./link.js";
import { sameRevision, validDigest, validRequestId, validRevision, validTx } from "./revision.js";
import { decodeText, split } from "./parts.js";
import type { Part } from "./parts.js";
import { transaction } from "./schema.js";
import type { SqliteBackend } from "./schema.js";

export type PlannedDelivery = Readonly<{
  requestId: string;
  action: LinkDelivery["action"];
  linkId: string;
  sourceDoc: Doc;
  sourceRev: Revision;
  targetDoc: Doc;
  targetBase: Revision;
  command: JsonText;
}>;

type FrozenCommand = Pick<PlannedDelivery, "command" | "targetBase">;
type OutboxLink = Pick<LinkPort, "init" | "add" | "plan" | "ackObserved" | "recordDelivery" | "staleTargets">;
type Observation = Omit<Parameters<LinkPort["ackObserved"]>[0], "state">;
type ReceiptEvidence = Receipt & { targetRev?: Revision };
export type DeliveryReceipt = Receipt & { targetRev: Revision };
type Envelope = Omit<PlannedDelivery, "command">;
type OutboxRow = { id: number; envelope: string };

function checkCommand(delivery: PlannedDelivery): void {
  const command = parseCanonical(delivery.command) as { requestId?: unknown; baseTx?: unknown } | null;
  if (!validRequestId(delivery.requestId) || !validRevision(delivery.targetBase) ||
      command?.requestId !== delivery.requestId || command.baseTx !== delivery.targetBase.tx) {
    throw new HostError("InvalidDelivery", { requestId: delivery.requestId });
  }
}

function receiptRevision(
  { requestId, targetBase }: Pick<PlannedDelivery, "requestId" | "targetBase">,
  receipt: ReceiptEvidence,
): Revision {
  const invalid = () => new HostError("InvalidDeliveryReceipt", { requestId });
  if (receipt?.requestId !== requestId || !validDigest(receipt.fingerprint) ||
      !validTx(receipt.tx) || BigInt(receipt.tx) !== BigInt(targetBase.tx) + 1n) throw invalid();
  let result: { ok?: unknown; value?: unknown } | null;
  try {
    result = parseCanonical(receipt.result) as typeof result;
  } catch {
    throw invalid();
  }
  const value = result?.value;
  if (result?.ok !== true || !validRevision(value) || value.tx !== receipt.tx || value.engine !== targetBase.engine ||
      (receipt.targetRev !== undefined && (!validRevision(receipt.targetRev) || !sameRevision(receipt.targetRev, value)))) {
    throw invalid();
  }
  const { tx, digest, engine } = value;
  return { tx, digest, engine };
}

function checkLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1024) throw new HostError("InvalidRequest");
}

export class SqliteLinkOutbox {
  constructor(private readonly storage: SqliteBackend, private readonly link: OutboxLink) {
    transaction(storage, () => {
      storage.sql.exec(`CREATE TABLE IF NOT EXISTS mayotray_link_state (
        doc TEXT PRIMARY KEY, state TEXT NOT NULL
      ) STRICT`);
      storage.sql.exec(`CREATE TABLE IF NOT EXISTS mayotray_link_outbox (
        id INTEGER PRIMARY KEY, doc TEXT NOT NULL, request_id TEXT NOT NULL,
        source_tx TEXT NOT NULL, envelope TEXT NOT NULL, receipt TEXT,
        UNIQUE (doc, request_id)
      ) STRICT`);
      const [uncounted] = storage.sql.exec(`SELECT 1 AS present FROM sqlite_schema
        WHERE type = 'table' AND name = 'mayotray_link_command' AND sql NOT LIKE '%part_count%'`);
      if (uncounted) storage.sql.exec("ALTER TABLE mayotray_link_command RENAME TO mayotray_link_command_uncounted");
      storage.sql.exec(`CREATE TABLE IF NOT EXISTS mayotray_link_command (
        id INTEGER NOT NULL REFERENCES mayotray_link_outbox(id) ON DELETE CASCADE,
        part INTEGER NOT NULL CHECK (part >= 0 AND part < part_count),
        part_count INTEGER NOT NULL, body BLOB NOT NULL CHECK (length(body) BETWEEN 1 AND 262144),
        PRIMARY KEY (id, part)
      ) STRICT, WITHOUT ROWID`);
      if (uncounted) {
        storage.sql.exec(`INSERT INTO mayotray_link_command (id, part, part_count, body)
          SELECT id, part, max(part) OVER (PARTITION BY id) + 1, body FROM mayotray_link_command_uncounted`);
        storage.sql.exec("DROP TABLE mayotray_link_command_uncounted");
      }
      storage.sql.exec(`CREATE INDEX IF NOT EXISTS mayotray_link_pending
        ON mayotray_link_outbox (doc, source_tx, id) WHERE receipt IS NULL`);
    });
  }

  registry(doc: Doc): LinkRegistry {
    const [row] = this.storage.sql.exec<{ state: string }>("SELECT state FROM mayotray_link_state WHERE doc = ?", doc);
    return row ? parseCanonical(row.state) as LinkRegistry : this.link.init();
  }

  #saveRegistry(doc: Doc, state: LinkRegistry): void {
    this.storage.sql.exec(`INSERT INTO mayotray_link_state (doc, state) VALUES (?, ?)
      ON CONFLICT (doc) DO UPDATE SET state = excluded.state`, doc, canonical(state));
  }

  addLink(spec: LinkSpec): void {
    const doc = spec.source.doc;
    transaction(this.storage, () => this.#saveRegistry(doc, this.link.add({ state: this.registry(doc), link: spec })));
  }

  ackObserved(doc: Doc, { linkId, sourceRev, changes, gap = false }: Observation): void {
    if (typeof linkId !== "string" || !Array.isArray(changes) || gap !== false || !validRevision(sourceRev)) {
      throw new HostError("InvalidRequest");
    }
    transaction(this.storage, () => {
      const [pending] = this.storage.sql.exec(`SELECT 1 FROM mayotray_link_outbox
        WHERE doc = ? AND source_tx <= ? AND receipt IS NULL AND json_extract(envelope, '$.linkId') = ? LIMIT 1`,
      doc, sourceRev.tx.padStart(20, "0"), linkId);
      if (pending) throw new HostError("InvalidRequest", { linkId });
      const state = this.registry(doc);
      this.#saveRegistry(doc, this.link.ackObserved({ state, linkId, sourceRev, changes }));
    });
  }

  stage(doc: Doc, revision: Revision, input: {
    changes?: LinkChange[];
    gap?: boolean;
    freeze(delivery: LinkDelivery): FrozenCommand;
  }): PlannedDelivery[] {
    const { sql } = this.storage;
    return transaction(this.storage, () => {
      const { deliveries } = this.link.plan({
        state: this.registry(doc), sourceDoc: doc, sourceRev: revision, changes: input.changes ?? [], gap: input.gap ?? false,
      });
      const staged = deliveries.map(planned => {
        const { requestId, link, action } = planned;
        const [saved] = sql.exec<OutboxRow>(
          "SELECT id, envelope FROM mayotray_link_outbox WHERE doc = ? AND request_id = ?", doc, requestId,
        );
        if (saved) {
          const delivery = this.#read(saved);
          if (!sameRevision(delivery.sourceRev, revision) || delivery.linkId !== link.id || delivery.targetDoc !== link.target.doc) {
            throw new HostError("DeliveryMismatch", { requestId });
          }
          return { delivery };
        }
        const { command, targetBase } = input.freeze(planned);
        const envelope = { requestId, action, linkId: link.id, sourceDoc: doc, sourceRev: revision, targetDoc: link.target.doc, targetBase };
        const delivery = { ...envelope, command };
        checkCommand(delivery);
        return { delivery, envelope: canonical(envelope) };
      });
      for (const { delivery, envelope } of staged) {
        if (envelope === undefined) continue;
        const { id } = [...sql.exec<{ id: number }>(`INSERT INTO mayotray_link_outbox (doc, request_id, source_tx, envelope)
          VALUES (?, ?, ?, ?) RETURNING id`, doc, delivery.requestId, revision.tx.padStart(20, "0"), envelope)][0]!;
        this.#saveCommand(id, delivery.command);
      }
      return staged.map(({ delivery }) => delivery);
    });
  }

  #saveCommand(id: number, command: JsonText): void {
    const parts = split(command);
    for (const [part, body] of parts.entries()) {
      this.storage.sql.exec("INSERT INTO mayotray_link_command (id, part, part_count, body) VALUES (?, ?, ?, ?)", id, part, parts.length, body);
    }
  }

  /** Replace a pending command after a definitive target base conflict, not after an ambiguous send. */
  rebase(doc: Doc, requestId: string, { command, targetBase }: FrozenCommand): PlannedDelivery {
    const { sql } = this.storage;
    return transaction(this.storage, () => {
      const [row] = sql.exec<OutboxRow & { receipt: string | null }>(
        "SELECT id, envelope, receipt FROM mayotray_link_outbox WHERE doc = ? AND request_id = ?", doc, requestId,
      );
      if (!row) throw new HostError("UnknownDelivery", { requestId });
      if (row.receipt !== null) throw new HostError("DeliveryMismatch", { requestId });
      const { command: _, ...prior } = this.#read(row);
      const envelope = { ...prior, targetBase };
      const delivery = { ...envelope, command };
      checkCommand(delivery);
      if (targetBase.engine !== prior.targetBase.engine || BigInt(targetBase.tx) <= BigInt(prior.targetBase.tx)) {
        throw new HostError("DeliveryMismatch", { requestId });
      }
      sql.exec("UPDATE mayotray_link_outbox SET envelope = ? WHERE id = ?", canonical(envelope), row.id);
      sql.exec("DELETE FROM mayotray_link_command WHERE id = ?", row.id);
      this.#saveCommand(row.id, command);
      return delivery;
    });
  }

  #read({ id, envelope }: OutboxRow): PlannedDelivery {
    const parts = [...this.storage.sql.exec<Part>(
      "SELECT part, part_count, body FROM mayotray_link_command WHERE id = ? ORDER BY part", id,
    )];
    try {
      const delivery = { ...parseCanonical(envelope) as Envelope, command: decodeText(parts) };
      checkCommand(delivery);
      return delivery;
    } catch {
      throw new HostError("CorruptOutbox");
    }
  }

  pending(doc: Doc, limit = 64): PlannedDelivery[] {
    checkLimit(limit);
    return Array.from(this.storage.sql.exec<OutboxRow>(
      `SELECT id, envelope FROM mayotray_link_outbox
        WHERE doc = ? AND receipt IS NULL ORDER BY source_tx, id LIMIT ?`, doc, limit,
    ), row => this.#read(row));
  }

  acknowledge(doc: Doc, receipt: ReceiptEvidence): "acknowledged" | "duplicate" {
    const { sql } = this.storage;
    return transaction(this.storage, () => {
      const [row] = sql.exec<OutboxRow & { source_tx: string; receipt: string | null }>(
        "SELECT id, source_tx, envelope, receipt FROM mayotray_link_outbox WHERE doc = ? AND request_id = ?", doc, receipt.requestId,
      );
      if (!row) throw new HostError("UnknownDelivery", { requestId: receipt.requestId });
      const delivery = parseCanonical(row.envelope) as Envelope;
      const targetRev = receiptRevision(delivery, receipt);
      const identity = { tx: receipt.tx, fingerprint: receipt.fingerprint };
      const bytes = canonical({ ...identity, targetRev });
      if (row.receipt !== null) {
        if (row.receipt !== bytes && row.receipt !== canonical(identity)) {
          throw new HostError("DeliveryReceiptMismatch", { requestId: receipt.requestId });
        }
        return "duplicate";
      }
      const [earlier] = sql.exec(`SELECT 1 FROM mayotray_link_outbox
        WHERE doc = ? AND (source_tx, id) < (?, ?) AND receipt IS NULL AND json_extract(envelope, '$.linkId') = ? LIMIT 1`,
      doc, row.source_tx, row.id, delivery.linkId);
      if (earlier) throw new HostError("OutOfOrderDelivery", { linkId: delivery.linkId, requestId: receipt.requestId });
      this.#saveRegistry(doc, this.link.recordDelivery({
        state: this.registry(doc), linkId: delivery.linkId, sourceRev: delivery.sourceRev,
        outcome: { kind: "applied", targetTx: receipt.tx, targetRev },
      }));
      sql.exec("UPDATE mayotray_link_outbox SET receipt = ? WHERE doc = ? AND request_id = ?", bytes, doc, receipt.requestId);
      return "acknowledged";
    });
  }

  staleTargets(doc: Doc, head: Revision) {
    return this.link.staleTargets({ state: this.registry(doc), sourceHeads: [{ doc, revision: head }] });
  }
}

export type DeliveryResult<R extends ReceiptEvidence = ReceiptEvidence> =
  { kind: "applied"; receipt: R } | { kind: "conflict"; head: Revision | null };
type Awaitable<T> = T | Promise<T>;

export async function drainOutbox(
  source: {
    pending(limit: number): Awaitable<PlannedDelivery[]>;
    acknowledge(receipt: DeliveryReceipt): Awaitable<unknown>;
  },
  send: (delivery: PlannedDelivery) => Awaitable<DeliveryResult>,
  limit = 64,
): Promise<{ acknowledged: number; blocked: { delivery: PlannedDelivery; head: Revision | null } | null }> {
  checkLimit(limit);
  let acknowledged = 0;
  for (const delivery of await source.pending(limit)) {
    const result = await send(delivery);
    if (result.kind === "conflict") return { acknowledged, blocked: { delivery, head: result.head } };
    const targetRev = receiptRevision(delivery, result.receipt);
    await source.acknowledge({ ...result.receipt, targetRev });
    acknowledged++;
  }
  return { acknowledged, blocked: null };
}

export async function receiveFrozenDelivery(
  delivery: PlannedDelivery,
  storage: StorageAdapter,
  apply: (command: JsonText, storage: StorageAdapter) => Promise<JsonText>,
): Promise<DeliveryResult<DeliveryReceipt>> {
  const { targetDoc, targetBase, requestId } = delivery;
  const command = delivery.command;
  checkCommand(delivery);
  if (!await storage.receipt(targetDoc, requestId)) {
    const head = await storage.head(targetDoc);
    if (!sameRevision(head, targetBase) && !await storage.receipt(targetDoc, requestId)) return { kind: "conflict", head };
  }
  try {
    const result = await apply(command, {
      head: doc => storage.head(doc),
      ...(storage.historyIdentity && { historyIdentity: doc => storage.historyIdentity!(doc) }),
      ...(storage.headCommitDigest && { headCommitDigest: doc => storage.headCommitDigest!(doc) }),
      receipt: (doc, id) => storage.receipt(doc, id),
      load: (doc, at) => storage.load(doc, at),
      range: (doc, after, through, includeCommit) => storage.range(doc, after, through, includeCommit),
      ...(storage.floor && { floor: doc => storage.floor!(doc) }),
      ...(storage.compact && {
        supportsReceiptPruning: storage.supportsReceiptPruning === true,
        compact: (doc, floor, checkpoint, digest, options) => {
          if (doc !== targetDoc) throw new HostError("InvalidDelivery", { requestId });
          return storage.compact!(doc, floor, checkpoint, digest, options);
        },
      }),
      commit: async (doc, proposal) => {
        if (doc !== targetDoc || proposal.receipt.requestId !== requestId) throw new HostError("InvalidDelivery", { requestId });
        if (!sameRevision(proposal.entry.base, targetBase)) return { kind: "conflict", head: await storage.head(doc) };
        return storage.commit(doc, proposal);
      },
    });
    const receipt = await storage.receipt(targetDoc, requestId);
    if (!receipt || receipt.result !== result) throw new HostError("InvalidDeliveryReceipt", { requestId });
    return { kind: "applied", receipt: { ...receipt, targetRev: receiptRevision(delivery, receipt) } };
  } catch (error) {
    if (error instanceof HostError && error.code === "Conflict") return { kind: "conflict", head: await storage.head(targetDoc) };
    throw error;
  }
}
