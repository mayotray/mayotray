import { isDigest, isRevision, isTx } from "./brain.js";
import { parseCanonical } from "./canonical.js";
import { corrupt } from "./integrity.js";
import type { Entry, Proposal, Receipt, Revision, TimeWindow, Tx } from "./types.js";

export function timeWindow(floor: Tx, through: Tx, entryAt: (tx: Tx) => Entry,
  seek: () => Tx | null): TimeWindow {
  const tx = seek();
  if (tx === null) return { previous: null, match: null, next: entryAt(floor) };
  return {
    previous: tx === floor ? null : entryAt(String(BigInt(tx) - 1n)),
    match: entryAt(tx),
    next: tx === through ? null : entryAt(String(BigInt(tx) + 1n)),
  };
}

export function searchTime(floor: Tx, through: Tx, cutoff: string, entryAt: (tx: Tx) => Entry): Tx | null {
  const limit = BigInt(cutoff);
  let low = BigInt(floor);
  let high = BigInt(through) + 1n;
  while (low < high) {
    const mid = (low + high) / 2n;
    const time = entryAt(String(mid)).commit?.header?.recordedAtMs;
    if (time !== undefined && !isTx(time)) corrupt();
    if (time === undefined || BigInt(time) <= limit) low = mid + 1n;
    else high = mid;
  }
  return low === BigInt(floor) ? null : String(low - 1n);
}

export function validRequestId(id: unknown): id is string {
  return typeof id === "string" && id.length >= 1 && id.length <= 128 && !/[^A-Za-z0-9_-]/.test(id);
}

export function validReceipt(receipt: Receipt): boolean {
  return validRequestId(receipt?.requestId) &&
    isTx(receipt.tx) && isDigest(receipt.fingerprint) && typeof receipt.result === "string";
}

export function checkProposal(head: Revision | null, { entry, receipt, checkpoint }: Proposal) {
  if (!isRevision(entry.revision) || !validReceipt(receipt) || receipt.tx !== entry.revision.tx ||
      (head === null ? entry.revision.tx !== "0" || !checkpoint :
        entry.revision.engine !== head.engine || BigInt(entry.revision.tx) !== BigInt(head.tx) + 1n)) corrupt();
  parseCanonical(receipt.result);
  parseCanonical(entry.operation);
  parseCanonical(entry.context);
  if (entry.diff !== null) parseCanonical(entry.diff);
}
