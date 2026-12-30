import { HostError, isRevision, isTx } from "./brain.js";
import { codeOf, corrupt, sameRevision } from "./history.js";
import type { Doc, Revision, StorageAdapter, Tx } from "./types.js";

export type RevisionChange<D> = {
  type: "revision"; docId: Doc; baseRevision: Revision | null; revision: Revision;
  tx: Tx; diff: D | null; actor?: string; receiptId?: string;
};

export type ResyncRequired = {
  type: "resync_required"; docId: Doc; sinceRevision: Revision; floor: Tx; head: Revision;
  reason: "compacted" | "unknown_revision";
};

export type RevisionEvent<D> = RevisionChange<D> | ResyncRequired;
export type SubscribeOptions = {
  sinceRevision?: Revision;
  signal?: AbortSignal;
  onError?(error: unknown): void;
};
export type RevisionSubscription = {
  ready: Promise<void>;
  poll(): Promise<void>;
  unsubscribe(): void;
};

const observers = new WeakMap<StorageAdapter, Map<Doc, Set<() => void>>>();

export function notifyCommit(storage: StorageAdapter, doc: Doc) {
  observers.get(storage)?.get(doc)?.forEach(wake => wake());
}

type Source<D> = {
  doc: Doc;
  storage: StorageAdapter;
  requireAccess(): Promise<void>;
  checkEngine(revision: Revision): void;
  genesis(head: Revision): Promise<RevisionChange<D>>;
  changes(tx: Tx, head: Revision, through: Tx, floor: Tx): Promise<RevisionChange<D>[]>;
};

export function revisionFeed<D>({ doc, storage, requireAccess, checkEngine, genesis, changes }: Source<D>) {
  return function subscribe(docId: Doc, { sinceRevision, signal, onError }: SubscribeOptions,
    listener: (event: RevisionEvent<D>) => void): RevisionSubscription {
    if (docId !== doc || typeof listener !== "function" || (sinceRevision !== undefined && !isRevision(sinceRevision))) {
      throw new HostError("InvalidRequest");
    }
    let cursor: Revision | null | undefined = sinceRevision && { ...sinceRevision };
    let closed = false;
    let dirty = false;
    let running: Promise<void> | undefined;
    const documents = observers.get(storage) ?? new Map<Doc, Set<() => void>>();
    const listeners = documents.get(doc) ?? new Set<() => void>();
    observers.set(storage, documents);
    documents.set(doc, listeners);

    function unsubscribe() {
      if (closed) return;
      closed = true;
      listeners.delete(wake);
      if (!listeners.size) documents.delete(doc);
      signal?.removeEventListener("abort", unsubscribe);
    }

    async function deliver(event: RevisionEvent<D>) {
      if (closed) return;
      cursor = { ...(event.type === "revision" ? event.revision : event.head) };
      await listener(structuredClone(event));
    }

    async function sync() {
      await requireAccess();
      if (closed) return;
      const floor = await storage.floor?.(doc) ?? "0";
      if (!isTx(floor)) corrupt();
      const head = await storage.head(doc);
      if (head) checkEngine(head);
      if (BigInt(floor) > BigInt(head?.tx ?? "0")) corrupt();
      if (cursor === undefined) {
        cursor = head;
        return;
      }
      if (!head) {
        if (cursor) throw new HostError("Conflict", { headTx: null });
        return;
      }
      if (cursor === null) await deliver(await genesis(head));
      while (cursor && !closed && !sameRevision(cursor, head)) {
        const after = BigInt(cursor.tx);
        if (after >= BigInt(floor) && after < BigInt(head.tx) && cursor.engine === head.engine) {
          const through = after + 128n < BigInt(head.tx) ? String(after + 128n) : head.tx;
          let page;
          try {
            page = await changes(cursor.tx, head, through, floor);
          } catch (error) {
            if (codeOf(error) !== "BelowFloor") throw error;
            const currentFloor = await storage.floor?.(doc) ?? "0";
            if (!isTx(currentFloor) || BigInt(currentFloor) <= after) throw error;
            dirty = true;
            return;
          }
          if (!page.length) corrupt();
          if (sameRevision(page[0]!.baseRevision, cursor)) {
            for (const event of page) {
              if (closed) return;
              await deliver(event);
            }
            continue;
          }
        }
        await deliver({ type: "resync_required", docId, sinceRevision: cursor, floor, head,
          reason: after < BigInt(floor) ? "compacted" : "unknown_revision" });
      }
    }

    async function drain() {
      try {
        while (dirty && !closed) {
          dirty = false;
          await sync();
        }
      } finally {
        running = undefined;
      }
    }

    function poll() {
      dirty = true;
      return running ??= Promise.resolve().then(drain);
    }
    function wake() {
      if (running) dirty = true;
      else void poll().catch(error => { if (!closed) onError?.(error); });
    }

    listeners.add(wake);
    if (signal?.aborted) unsubscribe();
    else signal?.addEventListener("abort", unsubscribe, { once: true });
    const ready = poll();
    void ready.catch(unsubscribe);
    return { ready, poll, unsubscribe };
  };
}
