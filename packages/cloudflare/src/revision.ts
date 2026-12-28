import type { Revision, Tx } from "@mayotray/host";

const maxTx = "18446744073709551615";

export function validTx(tx: unknown): tx is Tx {
  return typeof tx === "string" && tx.length > 0 && tx.length <= 20 && !/[^0-9]/.test(tx) &&
    (tx === "0" || tx[0] !== "0") && (tx.length < 20 || tx <= maxTx);
}

export function validDigest(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && !/[^a-f0-9]/.test(value);
}

export function validRevision(value: unknown): value is Revision {
  if (!value || typeof value !== "object") return false;
  const { tx, digest, engine } = value as Partial<Revision>;
  return validTx(tx) && validDigest(digest) && typeof engine === "string" && engine.length > 0 && engine.isWellFormed();
}

export function sameRevision(left: Revision | null, right: Revision | null): boolean {
  return left === null || right === null ? left === right :
    left.tx === right.tx && left.digest === right.digest && left.engine === right.engine;
}

export function validRequestId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 128 && !/[^A-Za-z0-9_-]/.test(value);
}
