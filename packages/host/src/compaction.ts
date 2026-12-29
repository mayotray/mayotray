import { HostError, isTx } from "./brain.js";
import type { CompactOptions, Tx } from "./types.js";

export const receiptPruneLimit = 1_000;

export function receiptPruneCutoff(newFloor: Tx, options?: CompactOptions): Tx | undefined {
  if (options === undefined) return;
  const field = "pruneReceiptsBeforeTx";
  if (options && typeof options === "object" && !Array.isArray(options)) {
    const proto = Object.getPrototypeOf(options);
    const keys = Reflect.ownKeys(options);
    if (proto === null || proto === Object.prototype) {
      if (!keys.length) return;
      const entry = Object.getOwnPropertyDescriptor(options, field);
      if (keys.length === 1 && entry?.enumerable && Object.hasOwn(entry, "value") &&
          isTx(entry.value) && isTx(newFloor) && BigInt(entry.value) <= BigInt(newFloor)) return entry.value;
    }
  }
  throw new HostError("InvalidRequest", { field });
}
