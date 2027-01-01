import { canonical, HostError, parseCanonical, type Tx } from "@mayotray/host";
import type { SelectionKey, SelectionLog, SelectionVersion } from "./types.js";

export const engine = "mayotray.selection/1";
export const catalogLimit = 4096;
const maxTx = "18446744073709551615";

export function corrupt(cause?: unknown): never {
  throw new HostError("CorruptCoordinator", {}, { cause });
}

export function isTx(value: unknown): value is Tx {
  return typeof value === "string" && value.length > 0 && !/[^0-9]/.test(value) &&
    (value === "0" || value[0] !== "0") && value.length <= 20 &&
    (value.length < 20 || value <= maxTx);
}

export function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && value.isWellFormed();
}

export function isKey(key: SelectionKey | null | undefined): key is SelectionKey {
  return !!key && text(key.doc, 512) && text(key.name, 128) && !!key.name.trim();
}

export function decode<T>(value: unknown, maxBytes?: number): T {
  if (typeof value !== "string") return corrupt();
  try {
    return parseCanonical(value, maxBytes) as T;
  } catch (cause) {
    return corrupt(cause);
  }
}

export function parseScope(scope: unknown) {
  const tuple = decode<[string, string, string]>(scope, 8192);
  if (!Array.isArray(tuple) || tuple.length !== 3) return corrupt();
  const [actor, doc, name] = tuple;
  const key = { doc, name };
  if (!text(actor, 512) || !isKey(key)) return corrupt();
  return { actor, key };
}

export function checkAppend(head: Tx | null, expected: Tx | null, entry: SelectionVersion<unknown>) {
  if (head !== expected) throw new HostError("SelectionConflict");
  if (!isTx(entry?.revision?.tx) || entry.revision.engine !== engine ||
      entry.revision.tx !== (head === null ? "0" : String(BigInt(head) + 1n)) ||
      (head === null ? entry.base !== null : entry.base?.tx !== head)) corrupt();
}

export function compareKeys(a: SelectionKey, b: SelectionKey) {
  return a.doc < b.doc ? -1 : a.doc > b.doc ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

export function createMemorySelectionLog<Ref>(): SelectionLog<Ref> {
  type Rows = { head: Tx; versions: Map<Tx, SelectionVersion<Ref>> };
  const catalog = new Map<string, Map<string, { key: SelectionKey; rows: Rows }>>();
  const rowsByScope = new Map<string, Rows>();
  let epoch = 0n;
  return {
    epoch: () => String(epoch),
    snapshot(actor) {
      const heads = Array.from(catalog.get(actor)?.values() ?? [], ({ key, rows }) => ({ key: { ...key }, tx: rows.head }));
      heads.sort((a, b) => compareKeys(a.key, b.key));
      return { epoch: String(epoch), heads };
    },
    get(scope, at) {
      const rows = rowsByScope.get(scope);
      const entry = rows?.versions.get(at ?? rows.head);
      return entry && structuredClone(entry);
    },
    append(scope, expected, entry, guard) {
      const { actor, key } = parseScope(scope);
      const saved = decode<SelectionVersion<Ref>>(canonical(entry));
      const rows = rowsByScope.get(scope);
      checkAppend(rows?.head ?? null, expected, saved);
      if (guard && guard() !== true) throw new HostError("SelectionConflict");
      checkAppend(rowsByScope.get(scope)?.head ?? null, expected, saved);
      const tx = saved.revision.tx;
      if (rows) {
        rows.head = tx;
        rows.versions.set(tx, saved);
      } else {
        const scopes = catalog.get(actor) ?? new Map();
        if (scopes.size >= catalogLimit) throw new HostError("SelectionCatalogLimit");
        const next = { head: tx, versions: new Map([[tx, saved]]) };
        scopes.set(scope, { key, rows: next });
        catalog.set(actor, scopes);
        rowsByScope.set(scope, next);
      }
      epoch++;
    },
  };
}
