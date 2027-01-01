import { afterEach, expect, it, vi } from "vitest";
import {
  compareFindings, findingIdentity, healthOf, isCoverage, isFinding, isFindingElement, isFindingsReport,
  isLocalFinding, isSubject, normalizeFindingsReport, runFindingsConformance, sortFindings,
  type CommitPin, type Finding, type FindingHop, type FindingsConformance, type FindingsReport, type LocalFinding,
} from "../src/index.js";
import * as wasm from "../src/wasm.js";

const issuer = "mayotray.sheet";
const local = (row: number): LocalFinding => ({
  severity: "warning", issuer, code: "NumericText", causeKey: `input:${row}`,
  subject: { sheetCell: { sheetId: 1, row, col: 1 } },
});
const cell = (row: number): Finding => ({ ...local(row), origin: { kit: "sheet", doc: "model", tx: "1" } });
const pin = (doc: string): CommitPin => ({
  doc, tx: "1", engine: "mayotray.sheet/1",
  stateDigest: "a".repeat(64), commitDigest: "b".repeat(64), buildDigest: "c".repeat(64),
});
const hop: FindingHop = { linkId: "revenue", generation: "1", sourcePin: pin("model"), targetPin: pin("report") };
const report = (...findings: LocalFinding[]): FindingsReport => ({ version: 1, coverage: { kind: "complete" }, findings });

it("sorts, identifies and reports health independently of hop provenance", () => {
  const later = cell(2);
  const earlier = cell(1);
  const original = [later, earlier];
  expect(compareFindings(earlier, later)).toBeLessThan(0);
  expect(sortFindings(original)).toEqual([earlier, later]);
  expect(original).toEqual([later, earlier]);
  const carried = { ...earlier, via: [hop], origin: { kit: "sheet", doc: "report" } };
  expect(isFinding(carried)).toBe(true);
  expect(findingIdentity(carried)).not.toBe(findingIdentity(earlier));
  expect(findingIdentity({ ...carried, via: [{ ...hop, generation: "2" }] })).not.toBe(findingIdentity(carried));
  expect(findingIdentity({
    ...carried, detail: "Updated", via: [{ ...hop, sourcePin: { ...hop.sourcePin, tx: "2" } }],
  })).toBe(findingIdentity(carried));
  expect(findingIdentity({ ...earlier, causeKey: "other" })).not.toBe(findingIdentity(earlier));
  expect(healthOf([])).toBe("ok");
  expect(healthOf([{ ...earlier, severity: "notice" }])).toBe("ok");
  expect(healthOf([earlier])).toBe("degraded");
  expect(healthOf([earlier, { ...earlier, severity: "error", code: "#DIV/0!" }])).toBe("failed");
  expect(isFinding(earlier)).toBe(true);
  expect(isFinding({ ...earlier, severity: "fatal" })).toBe(false);
});

it("checks Link selector bounds, order, namespaces and UTF-8 lengths", () => {
  const range = { sheetId: 0xffff_ffff, r1: 1, c1: 1, r2: 1_048_576, c2: 16_384 };
  expect(isFindingElement({ sheetRange: range })).toBe(true);
  for (const invalid of [
    { sheetId: 0 }, { sheetId: 2 ** 32 }, { r1: 2, r2: 1 }, { c1: 2, c2: 1 }, { r1: 0 },
    { c1: 1.1 }, { r2: 1_048_577 }, { c2: 16_385 }, { extra: true },
  ]) {
    const subject = { sheetRange: { ...range, ...invalid } };
    expect(isFindingElement(subject)).toBe(false);
    expect(isSubject(subject)).toBe(false);
    expect(isLocalFinding({ ...local(1), affectedSelectors: [subject] })).toBe(false);
  }
  expect(isFindingElement(local(99_999_999).subject)).toBe(false);
  expect(isFindingElement({ sheetName: { name: "ǰ".repeat(342) } })).toBe(true);
  for (const name of ["", " a", "b ", "a\nb", "c\x7f", "é".repeat(513), "ȿ".repeat(342), "\ud800"]) {
    expect(isFindingElement({ sheetName: { name } })).toBe(false);
  }
  for (const namespace of ["", "0test", "Test", "a:b", "x".repeat(65)]) {
    expect(isFindingElement({ named: { namespace, key: "x" } })).toBe(false);
  }
  expect(isFindingElement({ named: { namespace: "mayotray.doc", key: "é".repeat(512) } })).toBe(true);
  expect(isFindingElement({ named: { namespace: "mayotray.doc", key: "é".repeat(513) } })).toBe(false);
});

it("keeps structured display subjects separate from routing selectors", () => {
  const name = { sheetName: { name: "tax", scope: 1 } };
  expect(isSubject(name)).toBe(true);
  expect(isFindingElement(name)).toBe(false);
  expect(isSubject({ sheetName: { name: "tax", scope: 0 } })).toBe(false);
  expect(isSubject({ document: {} })).toBe(true);
  expect(isSubject({ document: { extra: 1 } })).toBe(false);
  const resource = { namespace: "mayotray.slides", segments: ["slides", "a/b", "elements", "check"] };
  const subject = { resource: { ...resource, span: { start: 0, end: 1 } } };
  expect(isSubject(subject)).toBe(true);
  expect(isFindingElement(subject)).toBe(false);
  for (const invalid of [
    { segments: [] }, { segments: [""] }, { segments: ["x".repeat(1025)] }, { segments: Array(17).fill("x") },
    { span: { start: 3, end: 2 } }, { span: { start: -0, end: 1 } }, { span: { start: 0, end: 2 ** 32 } },
  ]) expect(isSubject({ resource: { ...resource, ...invalid } })).toBe(false);
  const item: LocalFinding = {
    severity: "error", issuer: resource.namespace, code: "text_overflow", causeKey: "overflow:a", subject,
    affectedSelectors: [{ named: { namespace: resource.namespace, key: "slot/check" } }],
    evidence: [
      { witness: { id: "ref-1" } }, { related: { subject: name } },
      { quantity: { unit: "minor", value: "9007199254740993" } },
    ],
  };
  const copy = normalizeFindingsReport(report(item), resource.namespace);
  expect(copy).toEqual(report(item));
  resource.segments.pop();
  expect(copy.findings[0]?.subject).not.toEqual(subject);
});

it("rejects malformed coverage, duplicate causes and unbounded or noncanonical evidence", () => {
  expect(isCoverage({ kind: "truncated", reason: "FindingCount", bound: 1024 })).toBe(true);
  expect(isCoverage({ kind: "incomplete", reason: "Unresolved" })).toBe(true);
  for (const coverage of [
    { kind: "complete", reason: "ok" }, { kind: "incomplete" }, { kind: "truncated", reason: "Limit" },
    { kind: "truncated", reason: "Limit", bound: 0 }, { kind: "incomplete", reason: "bad", bound: 2 ** 53 },
  ]) expect(isFindingsReport({ ...report(), coverage })).toBe(false);
  expect(isFindingsReport({ ...report(), version: 2 })).toBe(false);
  expect(isFindingsReport({ ...report(), findings: Array(1) })).toBe(false);
  expect(isFindingsReport(report(...Array.from({ length: 1025 }, (_, i) => local(i + 1))))).toBe(false);
  expect(isFindingsReport(report(local(1), { ...local(1), code: "Other" }))).toBe(false);
  expect(isFindingsReport(report(local(1), { ...local(1), causeKey: "other" }))).toBe(true);
  expect(isFindingsReport(report(cell(1)))).toBe(false);
  expect(() => normalizeFindingsReport(report(local(1)), "mayotray.doc")).toThrow("EngineProtocol");
  for (const invalid of [
    { issuer: "sheet" }, { issuer: "mayotray.1" }, { detail: "é".repeat(129) }, { code: "a".repeat(129) },
    { root: "" }, { parents: Array(17).fill("cause") }, { parents: Array(4).fill("x".repeat(1024)) },
    { causeKey: " " }, { causeKey: "y".repeat(1025) }, { affectedSelectors: Array(17).fill(local(1).subject) },
    { evidence: Array(9).fill({ witness: { id: "x" } }) }, { evidence: [{ witness: { id: "" } }] },
    { evidence: [{ quantity: { unit: "minor", value: 123 } }] }, { detail: undefined },
    { evidence: [{ quantity: { unit: "minor", value: "1e3" } }] }, { evidence: [{ related: { subject: {} } }] },
    { [Symbol()]: "hidden" },
  ]) expect(isLocalFinding({ ...local(1), ...invalid })).toBe(false);
  const hostile = Object.defineProperty(local(1), "detail", { enumerable: true, get() { throw new Error("read"); } });
  expect(isLocalFinding(hostile)).toBe(false);
});

it("enforces bounded nonrecursive origins and exact commit pins", () => {
  const item = cell(1);
  for (const origin of [
    { kit: "sheet", tx: "01" }, { kit: "sheet", tx: "18446744073709551616" }, { kit: "", doc: "x" },
    { kit: "sheet", doc: "" }, { kit: "sheet", via: item.origin }, { kit: "sheet", extra: 1 },
  ]) expect(isFinding({ ...item, origin })).toBe(false);
  expect(isFinding({ ...item, via: Array(33).fill(hop) })).toBe(false);
  for (const invalid of [
    { linkId: "a/b" }, { generation: "" }, { sourcePin: { ...pin("model"), tx: "-1" } },
    { targetPin: { ...pin("report"), commitDigest: "short" } }, { extra: "x" },
  ]) expect(isFinding({ ...item, via: [{ ...hop, ...invalid }] })).toBe(false);
});

type State = { cells: number[] };
const sdk = ({ state }: { state: State }) => report(...state.cells.map(local));
const fixture = (): FindingsConformance<State> => ({
  issuer, wasm: new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)),
  sdk, positive: { cells: [1, 2] }, negative: { cells: [] },
});

function guest() {
  const run = vi.fn(({ v, op, state }: { v: number; op: string; state?: State }) => {
    expect({ v, op }).toEqual({ v: 1, op: "findings" });
    if (!state) throw new Error("Missing state");
    return { v: 1, ok: true, value: sdk({ state }) } as const;
  });
  vi.spyOn(wasm, "loadEngine").mockReturnValue({ info: { abi: 1, engine: `${issuer}/1`, schema: 1 }, run });
  return run;
}

afterEach(() => { vi.restoreAllMocks(); });

it("runs the shared conformance port against a deterministic sample", () => {
  const run = guest();
  const input = fixture();
  expect(runFindingsConformance(input)).toEqual(report(local(1), local(2)));
  expect(run).toHaveBeenCalledTimes(4);
  expect(() => runFindingsConformance({ ...input, issuer: "mayotray.doc" })).toThrow(/discovery/);
});

it("rejects empty, mutating, reordering, guest-divergent or duplicate-cause ports", () => {
  guest();
  const input = fixture();
  function check(sdk: FindingsConformance<State>["sdk"]) {
    return () => runFindingsConformance({ ...input, sdk });
  }
  expect(check(() => report())).toThrow(/positive/);
  expect(check(() => report(local(1), local(2)))).toThrow(/negative/);
  expect(check(() => report(local(1), local(1)))).toThrow("EngineProtocol");
  expect(check(() => report(local(99_999_999)))).toThrow("EngineProtocol");
  expect(check(() => ({ ...report(local(1)), coverage: { kind: "incomplete", reason: "Limit" } }))).toThrow(/complete/);
  expect(check(request => {
    request.state.cells.reverse();
    return sdk(request);
  })).toThrow(/mutated/);
  expect(input.positive.cells).toEqual([1, 2]);
  const shared = report(local(1), local(2));
  expect(check(() => { shared.findings.reverse(); return shared; })).toThrow(/Nondeterministic/);
  expect(check(() => report(local(2), local(1)))).toThrow(/disagree/);
});
