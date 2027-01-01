import { connect, type Entry, type TransactionalKV } from "./core.js";
export type { Key, Check, Entry, KeyValue, Scan, SnapshotReader, TransactionalKV, Write } from "./core.js";

export function createMemoryKV(): TransactionalKV {
  const data = new Map<string, Entry>();
  let counter = 0n;
  return connect({
    transaction: (_, run) => run(),
    lookup: key => data.get(key) ?? null,
    scan(start, after, limit, reverse) {
      const keys = [...data.keys()].filter(key =>
        key.startsWith(start) && (after === undefined || (reverse ? key < after : key > after))).sort();
      if (reverse) keys.reverse();
      return keys.slice(0, limit).map(key => [key, data.get(key)!]);
    },
    publish(batch) {
      const version = String(++counter);
      for (const [id, value] of batch) {
        if (value === null) data.delete(id);
        else data.set(id, { value, version });
      }
      return version;
    },
  });
}
