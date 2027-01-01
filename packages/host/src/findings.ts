import { isTx } from "./brain.js";
import { canonical } from "./canonical.js";
import { isCommitPin } from "./cuts.js";
import type { CommitPin, Tx } from "./types.js";
import { EngineError, loadEngine } from "./wasm.js";

export type Severity = "notice" | "warning" | "error";
export type FindingSeverity = Severity;
export type Health = "ok" | "degraded" | "failed";

type SheetPosition =
  | { sheetCell: { sheetId: number; row: number; col: number } }
  | { sheetRange: { sheetId: number; r1: number; c1: number; r2: number; c2: number } };

export type FindingElement = SheetPosition
  | { sheetName: { name: string } }
  | { named: { namespace: string; key: string } };

export type FindingSpan = { start: number; end: number };
export type Subject = SheetPosition
  | { sheetName: { name: string; scope?: number } }
  | { document: Record<string, never> }
  | { resource: { namespace: string; segments: string[]; span?: FindingSpan } };

export type FindingEvidence =
  | { witness: { id: string } }
  | { quantity: { unit: string; value: string } }
  | { related: { subject: Subject } };

export type LocalFinding = {
  severity: Severity;
  issuer: string;
  code: string;
  causeKey: string;
  subject: Subject;
  affectedSelectors?: FindingElement[];
  parents?: string[];
  root?: string;
  detail?: string;
  evidence?: FindingEvidence[];
};

export type Coverage =
  | { kind: "complete" }
  | { kind: "truncated"; reason: string; bound: number }
  | { kind: "incomplete"; reason: string; bound?: number };

export type FindingsReport = { version: 1; coverage: Coverage; findings: LocalFinding[] };
export type FindingOrigin = { kit: string; doc?: string; tx?: Tx };
export type FindingHop = { linkId: string; generation: string; sourcePin: CommitPin; targetPin: CommitPin };
export type Finding = LocalFinding & { origin: FindingOrigin; via?: readonly FindingHop[] };

const encoder = new TextEncoder();
const maxU32 = 0xffff_ffff;

function shape(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return false;
  return required.every(key => Object.hasOwn(value, key)) && Reflect.ownKeys(value).every(key => {
    if (typeof key !== "string" || (!required.includes(key) && !optional.includes(key))) return false;
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field?.enumerable && Object.hasOwn(field, "value");
  });
}

function list(value: unknown, max: number, valid: (entry: unknown) => boolean): value is unknown[] {
  if (!Array.isArray(value) || value.length > max || Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) {
    const field = Object.getOwnPropertyDescriptor(value, i);
    if (!field?.enumerable || !Object.hasOwn(field, "value") || !valid(field.value)) return false;
  }
  return true;
}

function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && value.isWellFormed() &&
    !value.startsWith(" ") && !value.endsWith(" ") && !/[\x00-\x1f\x7f]/.test(value) &&
    encoder.encode(value).length <= max;
}

function namespace(value: unknown): value is string {
  return text(value, 64) && /^[a-z][a-z0-9._-]*$/.test(value);
}

function kitId(value: unknown): value is string {
  return namespace(value) && /^mayotray\.[a-z]/.test(value);
}

function positive(value: unknown, max = maxU32): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max;
}

function simpleUpper(name: string) {
  let result = "";
  for (const scalar of name) {
    const upper = scalar.toUpperCase();
    result += [...upper].length === 1 ? upper : scalar;
  }
  return result;
}

function sheet(value: unknown, scoped: boolean) {
  if (shape(value, ["sheetCell"])) {
    const cell = value.sheetCell;
    return shape(cell, ["sheetId", "row", "col"]) && positive(cell.sheetId) &&
      positive(cell.row, 1_048_576) && positive(cell.col, 16_384);
  }
  if (shape(value, ["sheetRange"])) {
    const range = value.sheetRange;
    return shape(range, ["sheetId", "r1", "c1", "r2", "c2"]) && positive(range.sheetId) &&
      positive(range.r1) && positive(range.r2, 1_048_576) && range.r1 <= range.r2 &&
      positive(range.c1) && positive(range.c2, 16_384) && range.c1 <= range.c2;
  }
  if (!shape(value, ["sheetName"])) return false;
  const name = value.sheetName;
  return shape(name, ["name"], scoped ? ["scope"] : []) && text(name.name, 1024) &&
    encoder.encode(simpleUpper(name.name)).length <= 1024 && (!("scope" in name) || positive(name.scope));
}

export function isFindingElement(value: unknown): value is FindingElement {
  return sheet(value, false) || (shape(value, ["named"]) && shape(value.named, ["namespace", "key"]) &&
    namespace(value.named.namespace) && text(value.named.key, 1024));
}

export function isSubject(value: unknown): value is Subject {
  if (shape(value, ["document"])) return shape(value.document, []);
  if (!shape(value, ["resource"])) return sheet(value, true);
  const resource = value.resource;
  if (!shape(resource, ["namespace", "segments"], ["span"]) || !namespace(resource.namespace) ||
      !list(resource.segments, 16, segment => text(segment, 1024)) || !resource.segments.length) return false;
  if (!("span" in resource)) return true;
  const span = resource.span;
  const offset = (v: unknown): v is number => Object.is(v, 0) || positive(v);
  return shape(span, ["start", "end"]) && offset(span.start) && offset(span.end) && span.start <= span.end;
}

function evidence(value: unknown) {
  if (shape(value, ["witness"])) return shape(value.witness, ["id"]) && text(value.witness.id, 1024);
  if (shape(value, ["related"])) return shape(value.related, ["subject"]) && isSubject(value.related.subject);
  return shape(value, ["quantity"]) && shape(value.quantity, ["unit", "value"]) &&
    text(value.quantity.unit, 64) && text(value.quantity.value, 128) &&
    /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value.quantity.value);
}

const required = ["severity", "issuer", "code", "causeKey", "subject"];
const optional = ["affectedSelectors", "parents", "root", "detail", "evidence"];

export function isLocalFinding(value: unknown): value is LocalFinding {
  return shape(value, required, optional) &&
    (value.severity === "notice" || value.severity === "warning" || value.severity === "error") &&
    kitId(value.issuer) &&
    text(value.code, 128) && text(value.causeKey, 1024) && isSubject(value.subject) &&
    (!("affectedSelectors" in value) || list(value.affectedSelectors, 16, isFindingElement)) &&
    (!("parents" in value) || list(value.parents, 16, parent => text(parent, 1024))) &&
    (!("root" in value) || text(value.root, 1024)) && (!("detail" in value) || text(value.detail, 256)) &&
    (!("evidence" in value) || list(value.evidence, 8, evidence)) && encoder.encode(canonical(value)).length <= 4096;
}

export function isCoverage(value: unknown): value is Coverage {
  if (shape(value, ["kind"])) return value.kind === "complete";
  return shape(value, ["reason", "kind"], ["bound"]) && text(value.reason, 128) &&
    (value.kind === "truncated" || value.kind === "incomplete") &&
    ("bound" in value ? positive(value.bound, Number.MAX_SAFE_INTEGER) : value.kind === "incomplete");
}

export function isFindingsReport(value: unknown, issuer?: string): value is FindingsReport {
  if ((issuer !== undefined && !kitId(issuer)) || !shape(value, ["version", "coverage", "findings"]) ||
      value.version !== 1 || !isCoverage(value.coverage)) {
    return false;
  }
  const causes = new Set<string>();
  return list(value.findings, 1024, item => {
    if (!isLocalFinding(item) || (issuer !== undefined && item.issuer !== issuer) || causes.has(item.causeKey)) return false;
    causes.add(item.causeKey);
    return true;
  });
}

export function normalizeFindingsReport(value: unknown, issuer: string): FindingsReport {
  if (!kitId(issuer) || !isFindingsReport(value, issuer)) {
    throw new EngineError("EngineProtocol", { expected: "FindingsReport", issuer });
  }
  return JSON.parse(canonical(value)) as FindingsReport;
}

function hop(value: unknown) {
  return shape(value, ["linkId", "generation", "sourcePin", "targetPin"]) &&
    text(value.linkId, 85) && /^[A-Za-z0-9_-]+$/.test(value.linkId) &&
    text(value.generation, 128) && isCommitPin(value.sourcePin) && isCommitPin(value.targetPin);
}

export function isFinding(value: unknown): value is Finding {
  if (!shape(value, [...required, "origin"], [...optional, "via"])) return false;
  const { origin, via, ...local } = value;
  return isLocalFinding(local) && shape(origin, ["kit"], ["doc", "tx"]) && namespace(origin.kit) &&
    (!("doc" in origin) || text(origin.doc, 512)) && (!("tx" in origin) || isTx(origin.tx)) &&
    (!("via" in value) || list(via, 32, hop));
}

export function findingIdentity(finding: LocalFinding | Finding): string {
  const { severity, issuer, code, causeKey, subject } = finding;
  const origin = "origin" in finding ? finding.origin : undefined;
  const via = "via" in finding ? finding.via?.map(({ linkId, generation }) => ({ linkId, generation })) : undefined;
  return canonical({ severity, issuer, code, causeKey, subject,
    ...(origin ? { kit: origin.kit, doc: origin.doc ?? null } : {}), ...(via?.length ? { via } : {}) });
}

export function compareFindings(left: LocalFinding, right: LocalFinding): number {
  const a = findingIdentity(left);
  const b = findingIdentity(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortFindings<T extends LocalFinding>(findings: readonly T[]): T[] {
  return findings.map(item => ({ item, key: findingIdentity(item) }))
    .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    .map(({ item }) => item);
}

export function healthOf(findings: readonly LocalFinding[]): Health {
  if (findings.some(item => item.severity === "error")) return "failed";
  if (findings.some(item => item.severity === "warning")) return "degraded";
  return "ok";
}

export type FindingsConformance<S> = {
  issuer: string;
  sdk(input: { state: S }): FindingsReport;
  wasm: WebAssembly.Module | BufferSource;
  positive: S;
  negative: S;
};

export function runFindingsConformance<S>(input: FindingsConformance<S>): FindingsReport {
  const engine = loadEngine(input.wasm);
  const { info } = engine;
  if ("kit" in info ? info.kit !== input.issuer : info.engine !== `${input.issuer}/${info.schema}`) {
    throw new Error("Findings issuer does not match Wasm discovery");
  }
  function guest({ state }: { state: S }) {
    const reply = engine.run({ v: 1, op: "findings", state });
    if (!reply.ok) throw new Error(`Wasm findings refused: ${reply.code}`);
    return reply.value;
  }
  function check(state: S, positive: boolean): FindingsReport {
    const before = canonical({ state });
    function read(call: (request: { state: S }) => unknown, frozen = false) {
      const request = JSON.parse(before, frozen ? (_key, value) => Object.freeze(value) : undefined) as { state: S };
      const report = normalizeFindingsReport(call(request), input.issuer);
      if (canonical(request) !== before) throw new Error("Findings mutated the input");
      if (report.coverage.kind !== "complete" || (report.findings.length > 0) !== positive) {
        throw new Error("Expected complete positive and clean negative findings fixtures");
      }
      return report;
    }
    const first = read(input.sdk);
    const expected = canonical(first);
    if (canonical(read(input.sdk, true)) !== expected) throw new Error("Nondeterministic SDK findings");
    if (canonical(read(guest)) !== expected || canonical(read(guest)) !== expected) {
      throw new Error("Wasm and SDK findings disagree");
    }
    return first;
  }
  const positive = check(input.positive, true);
  check(input.negative, false);
  return positive;
}
