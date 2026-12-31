import type { SelectionLog, SelectionVersion } from "./selections.js";
import { parseCanonical, type Doc } from "@mayotray/host";
import type { LinkRegistry } from "@mayotray/link";
import { TrayError } from "./error.js";
import type { DeliveryFailure, EngineKind, HostApply, StagedDelivery } from "./types.js";

export type DocumentRecord = { doc: Doc; kind: EngineKind };
export type PendingSetup = DocumentRecord & {
  state: "pending_setup";
  actor: string;
  requestId: string;
  setup?: HostApply;
};

export type CoordinatorSnapshot = {
  version: number;
  registry: LinkRegistry;
  incarnations: Map<string, string>;
  documents: DocumentRecord[];
  initializing: PendingSetup[];
  pending: StagedDelivery[];
  failures: DeliveryFailure[];
};

export type Transition = {
  initialize?: PendingSetup;
  ready?: DocumentRecord;
  cancelSetup?: Doc;
  stage?: StagedDelivery;
  acknowledge?: string;
  dropPending?: string;
  failure?: DeliveryFailure;
  clearFailure?: string;
};

export interface TrayCoordinator {
  selections?: SelectionLog;
  read(): CoordinatorSnapshot;
  version(): number;
  registry(): LinkRegistry;
  documents(): DocumentRecord[];
  saveRegistry(state: LinkRegistry, version: number, transition?: Transition): void;
  stage(delivery: StagedDelivery, version?: number): void;
  pending(): StagedDelivery[];
  dropPending(linkId: string): void;
  failures(): DeliveryFailure[];
}

export function kindsMatch(kind: string): kind is EngineKind {
  return kind === "sheet" || kind === "slides" || kind === "doc";
}

export function coordinatorStore(
  read: () => CoordinatorSnapshot,
  version: () => number,
  commit: (before: CoordinatorSnapshot, after: CoordinatorSnapshot) => void,
): TrayCoordinator {
  function update(before: CoordinatorSnapshot, expected: number, registry: LinkRegistry, change: Transition) {
    if (expected !== before.version || !Number.isSafeInteger(expected + 1)) throw new TrayError("CoordinatorConflict");
    const incarnations = new Map(registry.links.map(({ id }) => [id, before.incarnations.get(id) ?? crypto.randomUUID()]));
    const next: CoordinatorSnapshot = { ...before, version: expected + 1, registry, incarnations };
    const { initialize, ready, cancelSetup, stage, acknowledge, dropPending, failure, clearFailure } = change;
    if (initialize) {
      if (before.documents.some(d => d.doc === initialize.doc) || before.initializing.some(d => d.doc === initialize.doc)) {
        throw new TrayError("CoordinatorConflict");
      }
      next.initializing = [...before.initializing, initialize];
    }
    if (ready || cancelSetup !== undefined) {
      next.initializing = before.initializing.filter(d => d.doc !== (ready?.doc ?? cancelSetup));
      if (ready) next.documents = [...before.documents, ready];
    }
    next.pending = before.pending.filter(row =>
      row.requestId !== acknowledge && row.requestId !== stage?.requestId && row.linkId !== dropPending &&
      incarnations.has(row.linkId));
    if (stage) next.pending.push(stage);
    next.failures = before.failures.filter(row =>
      row.linkId !== clearFailure && row.linkId !== failure?.linkId && incarnations.has(row.linkId));
    if (failure) next.failures.push(failure);
    commit(before, next);
  }

  return {
    read, version,
    registry: () => read().registry,
    documents: () => read().documents,
    pending: () => read().pending,
    failures: () => read().failures,
    saveRegistry: (state, expected, change = {}) => update(read(), expected, state, change),
    stage(delivery, expected) {
      const before = read();
      update(before, expected ?? before.version, before.registry, { stage: delivery });
    },
    dropPending(linkId) {
      const before = read();
      update(before, before.version, before.registry, { dropPending: linkId });
    },
  };
}

export function createMemoryCoordinator(): TrayCoordinator {
  let state: CoordinatorSnapshot = {
    version: 0, registry: { schema: 1, links: [], cursors: [] }, incarnations: new Map(),
    documents: [], initializing: [], pending: [], failures: [],
  };
  const versions = new Map<string, SelectionVersion[]>();
  const coordinator = coordinatorStore(() => structuredClone(state), () => state.version, (before, after) => {
    const next = structuredClone(after);
    if (state.version !== before.version) throw new TrayError("CoordinatorConflict");
    state = next;
  });
  return {
    ...coordinator,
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
  };
}
