import { EngineError } from "@mayotray/host";
import type { Revision } from "@mayotray/host";
import type {
  Block, BlockKind, DocChange, MutationDiff, Node, Part, Provenance, ResolvedAst, ResolvedPart, Root, Scalar, Slot,
  CommentAnchor, Proposal, RangeHandle, Review, RevisionOp, RevisionStep, SlotBinding, SlotLocation, Snapshot, Token,
} from "./types.js";

export const kitId = "mayotray.doc";
export const engineId = "mayotray.doc/1";

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

export function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string";
}

function list<T>(value: unknown, item: (entry: unknown) => entry is T): value is T[] {
  return Array.isArray(value) && value.every(item);
}

export function tx(value: unknown): value is string {
  return text(value) && value.length > 0 && value.length <= 20 && !/[^0-9]/.test(value) &&
    (value === "0" || value[0] !== "0") && (value.length < 20 || value <= "18446744073709551615");
}

function revision(value: unknown): value is Revision {
  return fields(value, "digest", "engine", "tx") && text(value.engine) && value.engine.length > 0 &&
    text(value.digest) && value.digest.length === 64 && !/[^a-f0-9]/.test(value.digest) && tx(value.tx);
}

function scalar(value: unknown): value is Scalar {
  if (fields(value, "kind")) return value.kind === "blank";
  if (!fields(value, "kind", "value")) return false;
  if (value.kind === "bool") return typeof value.value === "boolean";
  if (!text(value.value)) return false;
  switch (value.kind) {
    case "text":
    case "errorCode":
      return true;
    case "floatBits":
      return value.value.length === 16 && !/[^a-f0-9]/.test(value.value);
    case "i64Decimal": {
      if (value.value.length > 20 || !/^-?[0-9]+$/.test(value.value)) return false;
      const integer = BigInt(value.value);
      return String(integer) === value.value && BigInt.asIntN(64, integer) === integer;
    }
    default:
      return false;
  }
}

export function slot(value: unknown): value is Slot {
  return fields(value, "slotKey", "sourceDoc", "sourceRev", "value") &&
    text(value.slotKey) && text(value.sourceDoc) && revision(value.sourceRev) && scalar(value.value);
}

function binding(value: unknown): value is SlotBinding {
  if (!record(value) || !Object.keys(value).every(key => ["slotKey", "expected", "fallback", "format"].includes(key)) ||
      !text(value.slotKey)) return false;
  const { expected, fallback, format } = value;
  if (expected === "text" || expected === "date" || expected === "asset_uri") {
    return format === undefined && (fallback === undefined || (scalar(fallback) && fallback.kind === "text"));
  }
  return (expected === "i64" || expected === "percent_bps" || expected === "currency_minor") &&
    (format === undefined || (expected === "currency_minor" && text(format))) &&
    (fallback === undefined || (scalar(fallback) && fallback.kind === "i64Decimal"));
}

function part(value: unknown): value is Part {
  return (fields(value, "kind", "text") && value.kind === "literal" && text(value.text)) ||
    (fields(value, "kind", "slot") && value.kind === "slot" && binding(value.slot)) ||
    (fields(value, "kind", "token") && value.kind === "token" && text(value.token));
}

function token(value: unknown): value is Token {
  return fields(value, "key", "value") && text(value.key) && text(value.value);
}

export function root(value: unknown): value is Root {
  return fields(value, "kind", "title", "theme") && (value.kind === "document" || value.kind === "deck") &&
    text(value.title) && list(value.theme, token);
}

function blockKind(value: unknown): value is BlockKind {
  return value === "heading" || value === "paragraph" || value === "bullets" || value === "callout" ||
    value === "table" || value === "asset_ref";
}

function nodeWith<P>(value: unknown, item: (entry: unknown) => entry is P): value is Node<P> {
  return fields(value, "id", "kind", "title", "blocks") && text(value.id) && text(value.title) &&
    (value.kind === "section" || value.kind === "slide") &&
    list(value.blocks, (block): block is Block<P> =>
      fields(block, "id", "kind", "rows") && text(block.id) && blockKind(block.kind) &&
      list(block.rows, (row): row is P[] => list(row, item)));
}

export function node(value: unknown): value is Node {
  return nodeWith(value, part);
}

export function metadata(value: unknown): value is Pick<Snapshot, "engine" | "schema" | "tx"> {
  return fields(value, "engine", "schema", "tx") && value.engine === engineId && value.schema === 1 && tx(value.tx);
}

const offset = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 262144;
const affinity = (v: unknown) => v === "before" || v === "after";

function addressed(v: unknown, ...keys: string[]): v is Record<string, unknown> {
  if (!record(v) || !text(v.blockId)) return false;
  if (Object.hasOwn(v, "row")) {
    if (typeof v.row !== "number" || !Number.isInteger(v.row) || v.row < 0 || v.row >= 256) return false;
    keys.push("row");
    if (Object.hasOwn(v, "column")) {
      if (typeof v.column !== "number" || !Number.isInteger(v.column) || v.column < 0 || v.column >= 64) return false;
      keys.push("column");
    }
  }
  return fields(v, "blockId", ...keys);
}

export function range(v: unknown): v is RangeHandle {
  return addressed(v, "affinity", "baseRev", "end", "start") && affinity(v.affinity) &&
    tx(v.baseRev) && offset(v.start) && offset(v.end);
}

function revisionOp(v: unknown): v is RevisionOp {
  if (!record(v) || !range(v.range)) return false;
  switch (v.op) {
    case "replace": return fields(v, "op", "range", "text") && text(v.text);
    case "split":
    case "join": return fields(v, "op", "range", "rightId") && text(v.rightId);
    case "addAnchor": return fields(v, "op", "range", "text", "threadId") && text(v.text) && text(v.threadId);
    case "removeAnchor": return fields(v, "op", "range", "threadId") && text(v.threadId);
    default: return false;
  }
}

function proposal(v: unknown): v is Proposal {
  if (!record(v) || !text(v.actor) || !text(v.proposalId) || !list(v.ops, revisionOp)) return false;
  return v.status === "pending" ? fields(v, "actor", "proposalId", "status", "ops") :
    (v.status === "accepted" || v.status === "rejected") && text(v.resolvedBy) &&
    fields(v, "actor", "proposalId", "status", "ops", "resolvedBy");
}

function step(v: unknown): v is RevisionStep {
  if (!record(v) || !text(v.actor) || !offset(v.start) || !offset(v.end) || !offset(v.inserted)) return false;
  const extras = ["joined", "split", "addedAnchor", "removedAnchor"].filter(key => Object.hasOwn(v, key));
  return extras.length <= 1 && extras.every(key => text(v[key])) &&
    addressed(v, "actor", "start", "end", "inserted", ...extras);
}

function anchor(v: unknown): v is CommentAnchor {
  return addressed(v, "actor", "affinity", "commentId", "offset", "text") &&
    text(v.actor) && affinity(v.affinity) && text(v.commentId) && offset(v.offset) && text(v.text);
}

export function review(v: unknown): v is Review {
  return (fields(v, "rev", "anchors", "history", "proposals") ||
    (fields(v, "rev", "anchors", "history", "proposals", "reviewer") && text(v.reviewer))) &&
    tx(v.rev) && list(v.anchors, anchor) && list(v.history, step) && list(v.proposals, proposal);
}

export function snapshot(value: unknown): value is Snapshot {
  if (!record(value)) return false;
  const { doc_root, doc_nodes, doc_slots, doc_review, ...meta } = value;
  return metadata(meta) && root(doc_root) && list(doc_nodes, node) && list(doc_slots, slot) &&
    (!Object.hasOwn(value, "doc_review") || review(doc_review));
}

function provenance(value: unknown): value is Provenance {
  return fields(value, "fallback", "slotKey", "sourceDoc", "sourceRev") &&
    typeof value.fallback === "boolean" && text(value.slotKey) &&
    ((value.fallback && value.sourceDoc === null && value.sourceRev === null) ||
      (text(value.sourceDoc) && revision(value.sourceRev)));
}

function resolvedPart(value: unknown): value is ResolvedPart {
  return (fields(value, "text") && text(value.text)) ||
    (fields(value, "text", "token") && text(value.text) && text(value.token)) ||
    (fields(value, "text", "provenance") && text(value.text) && provenance(value.provenance));
}

export function resolvedAst(value: unknown): value is ResolvedAst {
  return fields(value, "root", "nodes", "tx") && root(value.root) && tx(value.tx) &&
    list(value.nodes, (entry): entry is Node<ResolvedPart> => nodeWith(entry, resolvedPart));
}

function docChange(value: unknown): value is DocChange {
  return fields(value, "element") && fields(value.element, "named") &&
    fields(value.element.named, "namespace", "key") && value.element.named.namespace === kitId &&
    text(value.element.named.key) &&
    (value.element.named.key === "root" || value.element.named.key === "review" ||
      /^(?:theme|slot|block|section|slide)\/./su.test(value.element.named.key));
}

export function mutationDiff(value: unknown): value is MutationDiff {
  return fields(value, "v", "baseTx", "tx", "sections", "slides", "blocks", "changedInputs", "recomputedDependents") &&
    value.v === 1 && tx(value.baseTx) && tx(value.tx) && list(value.sections, text) && list(value.slides, text) &&
    list(value.blocks, text) && list(value.changedInputs, docChange) && list(value.recomputedDependents, docChange);
}

export function location(value: unknown): value is SlotLocation {
  return fields(value, "nodeId", "blockId", "slotKey") && text(value.nodeId) && text(value.blockId) && text(value.slotKey);
}
