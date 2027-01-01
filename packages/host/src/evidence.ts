import { HostError, isDigest, isRevision, isTx } from "./brain.js";
import { canonical, parseCanonical } from "./canonical.js";
import { corrupt, sha256 } from "./integrity.js";
import type { Commit, CommitHeader, CommitPin, Doc, Entry, RecordingTime, Revision, TxMeta } from "./types.js";

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function validMeta(meta: TxMeta): boolean {
  return !!meta && text(meta.actor) && ["event", "decision", "derived", "revert"].includes(meta.cause) &&
    (meta.outcomeId === undefined || text(meta.outcomeId)) && (meta.reason === undefined || text(meta.reason)) &&
    (meta.evidenceRefs === undefined || (Array.isArray(meta.evidenceRefs) && meta.evidenceRefs.every(text))) &&
    (meta.inputTags === undefined || (!!meta.inputTags && typeof meta.inputTags === "object" &&
      !Array.isArray(meta.inputTags) && Object.values(meta.inputTags).every(text))) &&
    Object.keys(meta).every(k => ["actor", "cause", "outcomeId", "inputTags", "reason", "evidenceRefs"].includes(k));
}

export function recordingTime(observedAtMs: string, parent?: Commit): RecordingTime {
  if (!isTx(observedAtMs)) throw new HostError("InvalidRequest", { field: "recordedAtMs" });
  const prior = parent?.header.recordedAtMs;
  return prior !== undefined && BigInt(observedAtMs) < BigInt(prior)
    ? { recordedAtMs: prior, observedAtMs } : { recordedAtMs: observedAtMs };
}

export async function createCommit(doc: Doc, entry: Entry, parentCommitDigest: string | null,
  buildDigest: string | null, txMeta: TxMeta, time?: RecordingTime): Promise<Commit> {
  const { revision: { engine, tx, digest: stateDigest }, build, tier } = entry;
  const [opDigest, ctxDigest, patchDigest, diffDigest] = await Promise.all([
    sha256(entry.operation), sha256(entry.context), sha256(canonical(entry.patch)), sha256(entry.diff ?? "null"),
  ]);
  const header: CommitHeader = {
    schema: "mayotray.commit/1", doc, engine, tx, stateDigest, parentCommitDigest, buildDigest,
    build, tier, opDigest, ctxDigest, patchDigest, diffDigest, txMeta, ...time,
  };
  return { header, commitDigest: await sha256(canonical(header)) };
}

export function legacyCommitDigest(doc: Doc, revision: Revision): Promise<string> {
  return sha256(canonical({ schema: "mayotray.legacy-state/1", doc, revision }));
}

export function pinOf(commit?: Commit): CommitPin {
  if (!commit?.header.buildDigest) throw new HostError("BuildUnavailable");
  const { doc, engine, tx, stateDigest, buildDigest } = commit.header;
  return { doc, engine, tx, stateDigest, buildDigest, commitDigest: commit.commitDigest };
}

export async function verifyHeader(commit: Commit, doc: Doc, revision: Revision) {
  const h = commit?.header;
  if (!h || h.schema !== "mayotray.commit/1" || h.doc !== doc || !text(doc) || h.engine !== revision.engine ||
      (h.recordedAtMs !== undefined && !isTx(h.recordedAtMs)) ||
      (h.observedAtMs !== undefined && (h.tx === "0" || !isTx(h.observedAtMs) ||
        h.recordedAtMs === undefined || BigInt(h.observedAtMs) >= BigInt(h.recordedAtMs))) ||
      !isTx(h.tx) || h.tx !== revision.tx || h.stateDigest !== revision.digest ||
      ![h.stateDigest, h.opDigest, h.ctxDigest, h.patchDigest, h.diffDigest].every(isDigest) ||
      (h.buildDigest !== null && !isDigest(h.buildDigest)) || !text(h.build) || !text(h.tier) ||
      (h.tx === "0" ? h.parentCommitDigest !== null : !isDigest(h.parentCommitDigest)) ||
      !validMeta(h.txMeta) || await sha256(canonical(h)) !== commit.commitDigest) corrupt();
}

export async function verifyEntry(doc: Doc, entry: Entry, parent?: Commit) {
  const { commit, revision } = entry;
  if (!commit) {
    if (parent) corrupt();
    return;
  }
  await verifyHeader(commit, doc, revision);
  if (typeof entry.operation !== "string" || typeof entry.context !== "string" ||
      (revision.tx === "0" ? entry.diff !== null : typeof entry.diff !== "string")) corrupt();
  const { header: { parentCommitDigest, buildDigest, txMeta, recordedAtMs, observedAtMs } } = commit;
  if (parent && parentCommitDigest !== parent.commitDigest) corrupt();
  const prior = parent?.header.recordedAtMs;
  if (prior !== undefined && (recordedAtMs === undefined || BigInt(recordedAtMs) < BigInt(prior))) corrupt();
  if (parent && observedAtMs !== undefined && prior !== recordedAtMs) corrupt();
  const time = recordedAtMs === undefined ? undefined : { recordedAtMs, ...(observedAtMs !== undefined && { observedAtMs }) };
  const expected = await createCommit(doc, entry, parentCommitDigest, buildDigest, txMeta, time);
  if (expected.commitDigest !== commit.commitDigest) corrupt();
  if (txMeta.cause === "revert") {
    const { target, op } = parseCanonical(entry.operation) as { target: Revision; op: string };
    if (op !== "transition" || !isRevision(target) || target.engine !== revision.engine ||
        !entry.targetState || await sha256(entry.targetState) !== target.digest) corrupt();
  } else if (entry.targetState !== undefined) corrupt();
}
