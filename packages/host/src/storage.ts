import { isDigest, isRevision, isTx } from "./brain.js";
import { parseCanonical } from "./canonical.js";
import { corrupt } from "./integrity.js";
import type { Proposal, Receipt, Revision } from "./types.js";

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
