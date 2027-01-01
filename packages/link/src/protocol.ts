import { isFindingsReport, type Revision } from "@mayotray/host";
import type {
  AppliedDelivery, CutBlocker, CutCheck, Delivery, ElementRef, Endpoint, LinkCursor, LinkRegistry, LinkSpec, Plan, RetryState,
  PolicyDecision, SearchEvent, StaleTarget,
} from "./index.js";

export function fields<K extends string>(value: unknown, ...keys: K[]): value is Record<K, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export const list = <T>(value: unknown, guard: (entry: unknown) => entry is T): value is T[] =>
  Array.isArray(value) && value.every(guard);

const string = (value: unknown): value is string => typeof value === "string";
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const tx = (value: unknown): value is string =>
  string(value) && value.length > 0 && value.length <= 20 && !/[^0-9]/.test(value) &&
  (value === "0" || value[0] !== "0") && (value.length < 20 || value <= "18446744073709551615");

function revision(value: unknown): value is Revision {
  return fields(value, "digest", "engine", "tx") && tx(value.tx) && string(value.engine) &&
    string(value.digest) && value.digest.length === 64 && !/[^0-9a-f]/.test(value.digest);
}

function element(value: unknown): value is ElementRef {
  if (fields(value, "sheetCell")) {
    const point = value.sheetCell;
    return fields(point, "sheetId", "row", "col") && positive(point.sheetId) && positive(point.row) && positive(point.col);
  }
  if (fields(value, "sheetRange")) {
    const range = value.sheetRange;
    return fields(range, "sheetId", "r1", "r2", "c1", "c2") &&
      positive(range.sheetId) && positive(range.r1) && positive(range.r2) && positive(range.c1) && positive(range.c2);
  }
  if (fields(value, "sheetName")) return fields(value.sheetName, "name") && string(value.sheetName.name);
  return fields(value, "named") && fields(value.named, "namespace", "key") && string(value.named.namespace) && string(value.named.key);
}

function endpoint(value: unknown): value is Endpoint {
  return fields(value, "doc", "element") && string(value.doc) && element(value.element);
}

export function spec(value: unknown): value is LinkSpec {
  return fields(value, "id", "source", "target", "enabled", "mode", "transform") &&
    string(value.id) && endpoint(value.source) && endpoint(value.target) &&
    typeof value.enabled === "boolean" && (value.mode === "push" || value.mode === "pull") && string(value.transform);
}

function applied(value: unknown): value is AppliedDelivery {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { sourceRev, targetTx, targetRev, requestId, mappingVersion, ...rest } = value as Record<string, unknown>;
  return Object.keys(rest).length === 0 && revision(sourceRev) && tx(targetTx) &&
    (targetRev === undefined || (revision(targetRev) && targetRev.tx === targetTx)) &&
    (requestId === undefined || string(requestId)) && (mappingVersion === undefined || string(mappingVersion));
}

function retry(value: unknown): value is RetryState {
  return fields(value, "attempts", "deadLetter", "reason", "sourceRev") &&
    positive(value.attempts) && typeof value.deadLetter === "boolean" && string(value.reason) && revision(value.sourceRev);
}

function cursor(value: unknown): value is LinkCursor {
  return (fields(value, "linkId", "lastApplied", "retry") || fields(value, "linkId", "lastApplied", "retry", "observedThrough")) &&
    string(value.linkId) && (value.lastApplied === null || applied(value.lastApplied)) &&
    (value.retry === null || retry(value.retry)) && (!("observedThrough" in value) || revision(value.observedThrough));
}

export function registry(value: unknown): value is LinkRegistry {
  return fields(value, "schema", "links", "cursors") && value.schema === 1 && list(value.links, spec) && list(value.cursors, cursor);
}

function delivery(value: unknown): value is Delivery {
  return fields(value, "action", "link", "requestId") && (value.action === "deliver" || value.action === "fullResync") &&
    spec(value.link) && string(value.requestId);
}

export function plan(value: unknown): value is Plan {
  return fields(value, "deliveries", "sourceDoc", "sourceRev") &&
    list(value.deliveries, delivery) && string(value.sourceDoc) && revision(value.sourceRev);
}

export function policyDecision(value: unknown, count: number): value is PolicyDecision {
  return fields(value, "action", "good", "findings", "sourceIndexes") &&
    (value.action === "pass" || value.action === "hold" || value.action === "block") &&
    typeof value.good === "boolean" && (!value.good || value.action === "pass") &&
    Array.isArray(value.findings) && isFindingsReport({ version: 1, coverage: { kind: "complete" }, findings: value.findings }) &&
    Array.isArray(value.sourceIndexes) && value.sourceIndexes.length === value.findings.length &&
    value.sourceIndexes.every(i => i === null || (Number.isSafeInteger(i) && i >= 0 && i < count));
}

export const cutReasons = [
  "missingSource", "missingTarget", "digestMismatch", "unknownHistory", "sourceBehind",
  "targetBehind", "unobserved", "pending", "deadLetter",
] as const;
const reasons: ReadonlySet<unknown> = new Set(cutReasons);

function cutBlocker(value: unknown): value is CutBlocker {
  return fields(value, "linkId", "reason") && string(value.linkId) && reasons.has(value.reason);
}

export function cutCheck(value: unknown): value is CutCheck {
  return fields(value, "blockers", "consistent", "settled") && list(value.blockers, cutBlocker) &&
    typeof value.consistent === "boolean" && value.settled === (value.blockers.length === 0) &&
    (!value.settled || value.consistent);
}

export function stale(value: unknown): value is StaleTarget {
  return fields(value, "lag", "lastApplied", "link", "retry", "sourceHead") &&
    tx(value.lag) && spec(value.link) && revision(value.sourceHead) &&
    (value.lastApplied === null || applied(value.lastApplied)) && (value.retry === null || retry(value.retry));
}

export function event(value: unknown): value is SearchEvent {
  return fields(value, "endpoint", "revision") && endpoint(value.endpoint) && revision(value.revision);
}
