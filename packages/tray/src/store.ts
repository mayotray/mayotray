import type { SelectionLog, SelectionVersion } from "./selections.js";
import { canonical, parseCanonical } from "@mayotray/host";
import type { Doc } from "@mayotray/host";
import type { LinkRegistry } from "@mayotray/link";
import { TrayError } from "./error.js";
import type { DeliveryFailure, EngineKind, StagedDelivery } from "./types.js";

export type DocumentRecord = { doc: Doc; kind: EngineKind };

export interface TrayCoordinator {
  selections?: SelectionLog;
  registry(): LinkRegistry;
  saveRegistry(state: LinkRegistry): void;
  documents(): DocumentRecord[];
  registerDocument(record: DocumentRecord): void;
  stage(delivery: StagedDelivery): void;
  pending(): StagedDelivery[];
  staged(requestId: string): StagedDelivery | undefined;
  acknowledge(requestId: string): void;
  dropPending(linkId: string): void;
  failures(): DeliveryFailure[];
  recordFailure(failure: DeliveryFailure): void;
  clearFailure(linkId: string): void;
}

type Stored = StagedDelivery & { receipt: string | null };

function clone<T>(value: T): T {
  return parseCanonical(canonical(value)) as T;
}

export function kindsMatch(kind: string): kind is EngineKind {
  return kind === "sheet" || kind === "slides" || kind === "doc";
}

export function createMemoryCoordinator(): TrayCoordinator {
  const versions = new Map<string, SelectionVersion[]>();
  let registry: LinkRegistry = { schema: 1, links: [], cursors: [] };
  const docs = new Map<Doc, EngineKind>();
  const outbox = new Map<string, Stored>();
  const failed = new Map<string, DeliveryFailure>();
  return {
    selections: {
      keys(actor) {
        const keys = [];
        for (const key of versions.keys()) {
          const [owner, doc, name] = parseCanonical(key) as string[];
          if (owner === actor && doc && name) keys.push({ doc, name });
        }
        return keys;
      },
      get(scope, at) {
        const rows = versions.get(scope);
        const row = at === undefined ? rows?.at(-1) : rows?.find(entry => entry.revision.tx === at);
        return row && structuredClone(row);
      },
      append(scope, expected, entry) {
        const rows = versions.get(scope) ?? [];
        if ((rows.at(-1)?.revision.tx ?? null) !== expected) throw new TrayError("SelectionConflict");
        rows.push(structuredClone(entry));
        versions.set(scope, rows);
      },
    },
    registry: () => clone(registry),
    saveRegistry(state) { registry = clone(state); },
    documents: () => [...docs.entries()].map(([doc, kind]) => ({ doc, kind })),
    registerDocument({ doc, kind }) {
      if (!kindsMatch(kind)) throw new TrayError("InvalidRequest", { kind });
      const prior = docs.get(doc);
      if (prior !== undefined && prior !== kind) throw new TrayError("EngineMismatch", { doc, expected: prior, actual: kind });
      docs.set(doc, kind);
    },
    stage(delivery) {
      const saved = outbox.get(delivery.requestId);
      if (saved?.receipt) {
        const { receipt: _, ...prior } = saved;
        if (canonical(prior) !== canonical(delivery)) throw new TrayError("DeliveryMismatch", { requestId: delivery.requestId });
        return;
      }
      outbox.set(delivery.requestId, { ...clone(delivery), receipt: null });
    },
    pending() {
      return [...outbox.values()].filter(row => row.receipt === null)
        .sort((a, b) => a.sourceRev.tx.padStart(20, "0") < b.sourceRev.tx.padStart(20, "0") ? -1 :
          a.sourceRev.tx === b.sourceRev.tx ? a.requestId < b.requestId ? -1 : 1 : 1)
        .map(({ receipt: _, ...delivery }) => delivery);
    },
    staged(requestId) {
      const row = outbox.get(requestId);
      if (!row) return undefined;
      const { receipt: _, ...delivery } = row;
      return delivery;
    },
    acknowledge(requestId) {
      const row = outbox.get(requestId);
      if (!row) return;
      row.receipt = "acked";
    },
    dropPending(linkId) {
      for (const [requestId, row] of outbox) {
        if (row.linkId === linkId && row.receipt === null) outbox.delete(requestId);
      }
    },
    failures: () => [...failed.values()].map(clone),
    recordFailure(failure) { failed.set(failure.linkId, clone(failure)); },
    clearFailure(linkId) { failed.delete(linkId); },
  };
}
