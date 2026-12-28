import { readFileSync } from "node:fs";
import { beforeAll, expect, it } from "vitest";
import { canonical, run } from "@mayotray/host";

const empty = { schema: 1, cursors: [], links: [] };
const cell = (col: number) => ({ sheetCell: { col, row: 1, sheetId: 1 } });
const edge = (id: string, from: string, to: string, col = 1) => ({
  id, enabled: true, mode: "push", transform: "",
  source: { doc: from, element: cell(col) }, target: { doc: to, element: cell(1) },
});
const rev = (tx: number) => ({ tx: String(tx), engine: "mayotray.sheet/1", digest: "a".repeat(64) });
const pin = (doc: string, tx: number, digest = rev(tx).digest) => ({ doc, tx: String(tx), digest });
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let guest: WebAssembly.Module;

beforeAll(() => {
  const wasm = new URL(import.meta.resolve("@mayotray/link/wasm/link.wasm"));
  guest = new WebAssembly.Module(readFileSync(wasm));
  expect(WebAssembly.Module.imports(guest)).toEqual([]);
});

function frame(op: string, args: object) {
  const bytes = encoder.encode(canonical({ op, v: 1, ...args }));
  return JSON.parse(decoder.decode(run(guest, bytes, { entrypoint: "mayotray_link_run" })));
}

it("builds 1,024 links in one frame and rejects cycles without partial results", () => {
  const links = Array.from({ length: 1024 }, (_, i) => edge(`e${String(i).padStart(4, "0")}`, "A", `B${i}`));
  const result = frame("link.add", { state: empty, links: links.toReversed() });
  expect(result).toEqual({ ok: true, v: 1, value: { ...empty, links } });
  expect(frame("link.add", { state: result.value, link: edge("extra", "X", "Y") }).code).toBe("LimitExceeded");
  expect(frame("link.add", { state: empty, link: links[0], links }).code).toBe("InvalidRequest");
  const back = edge("z", "B0", "A");
  const failure = frame("link.add", { state: empty, links: [...links.slice(0, -1), back] });
  expect(failure).toEqual({ ok: false, v: 1, code: "CycleDetected", details: { path: ["e0000", "z", "e0000"] } });
});

it("checks optional formula dependencies on import, add and enable", () => {
  const state = { ...empty, links: [edge("ad", "A", "D")] };
  const link = edge("da", "D", "A", 3);
  const dependencies = [{ doc: "D", input: { sheetRange: { sheetId: 1, c1: 1, c2: 2, r1: 1, r2: 1 } }, output: cell(3) }];
  const added = frame("link.add", { state, link }).value;
  const disabled = frame("link.setEnabled", { state: added, linkId: "da", enabled: false }).value;
  const failure = { ok: false, v: 1, code: "CycleDetected", details: { path: ["ad", "~0", "da", "ad"] } };
  expect(frame("link.add", { state, link, dependencies })).toEqual(failure);
  expect(frame("link.validate", { state: added, dependencies })).toEqual(failure);
  expect(frame("link.setEnabled", { state: disabled, linkId: "da", enabled: true, dependencies })).toEqual(failure);
});

it("round-trips lossless scalar tags and optional applied breadcrumbs through Wasm", () => {
  for (const scalar of [{ kind: "blank" }, { kind: "bool", value: false }, { kind: "text", value: "#N/A" },
    { kind: "errorCode", value: "#N/A" }, { kind: "floatBits", value: "8000000000000000" },
    { kind: "i64Decimal", value: "-9223372036854775808" }]) {
    expect(frame("link.validateScalar", { scalar }).value).toEqual(scalar);
  }
  const state = { ...empty, links: [edge("ab", "A", "B")] };
  const sourceRev = rev(1);
  const applied = { targetTx: "3", targetRev: rev(3), requestId: "receipt", mappingVersion: "usd/1" };
  const outcome = { kind: "applied", ...applied };
  const stored = frame("link.recordDelivery", { state, linkId: "ab", sourceRev, outcome }).value;
  expect(stored.cursors[0].lastApplied).toEqual({ ...applied, sourceRev });
  const stale = frame("link.staleTargets", { state: stored, sourceHeads: [{ doc: "A", revision: rev(2) }] });
  expect(stale.value[0].lastApplied).toEqual({ ...applied, sourceRev });
});

it("acknowledges only contiguous unrelated edits without manufacturing a target write", () => {
  const state = { ...empty, links: [edge("ab", "A", "B")] };
  const outcome = { kind: "applied", targetTx: "8", targetRev: rev(8) };
  const applied = frame("link.recordDelivery", { state, linkId: "ab", sourceRev: rev(4), outcome }).value;
  const changes = [{ element: cell(2) }];
  const args = { state: applied, sourceRev: rev(5), changes, gap: false };
  expect(frame("link.plan", { ...args, sourceDoc: "A" }).value.deliveries).toEqual([]);
  const ack = { ...args, linkId: "ab" };
  const observed = frame("link.ackObserved", ack).value;
  expect(observed.cursors).toEqual([{ ...applied.cursors[0], observedThrough: rev(5) }]);
  const sourceHeads = [{ doc: "A", revision: rev(5) }];
  expect(frame("link.staleTargets", { state: applied, sourceHeads }).value[0].lag).toBe("1");
  expect(frame("link.staleTargets", { state: observed, sourceHeads }).value).toEqual([]);
  expect(frame("link.ackObserved", { ...ack, state: observed }).value).toEqual(observed);
  for (const override of [{ gap: true }, { changes: [{ element: cell(1) }] }, { sourceRev: rev(6) }]) {
    expect(frame("link.ackObserved", { ...ack, ...override }).code).toBe("InvalidRequest");
  }
  const deferred = { kind: "deferred", reason: "offline" };
  const pending = frame("link.recordDelivery", { state: observed, linkId: "ab", sourceRev: rev(6), outcome: deferred }).value;
  expect(frame("link.ackObserved", { ...ack, state: pending, sourceRev: rev(6) }).code).toBe("InvalidRequest");
  const members = [pin("A", 6), pin("B", 8)];
  expect(frame("link.checkCut", { state: pending, members }).value.blockers).toEqual([{ linkId: "ab", reason: "pending" }]);
  const conflicting = [{ ...pending.cursors[0], observedThrough: rev(6) }];
  expect(frame("link.validate", { state: { ...pending, cursors: conflicting } }).code).toBe("InvalidRegistry");
});

it("checks cut membership, both directions of delivery inclusion and exact known pin digests", () => {
  const initial = { ...empty, links: [edge("ab", "A", "B")] };
  const outcome = { kind: "applied", targetTx: "8", targetRev: rev(8) };
  const applied = frame("link.recordDelivery", { state: initial, linkId: "ab", sourceRev: rev(4), outcome }).value;
  const state = frame("link.ackObserved", { state: applied, linkId: "ab", sourceRev: rev(5), changes: [], gap: false }).value;
  const check = (...members: ReturnType<typeof pin>[]) => frame("link.checkCut", { state, members });
  const blocked = (reason: string, consistent = false) => ({
    consistent, settled: false, blockers: [{ linkId: "ab", reason }],
  });
  const other = "b".repeat(64);
  expect(check(pin("A", 4), pin("B", 7)).value).toEqual(blocked("targetBehind", true));
  expect(check(pin("A", 3), pin("B", 8)).value).toEqual(blocked("sourceBehind"));
  expect(check(pin("A", 6), pin("B", 8)).value).toEqual(blocked("unobserved", true));
  expect(check(pin("A", 4)).value).toEqual(blocked("missingTarget"));
  expect(check(pin("B", 8)).value).toEqual(blocked("missingSource"));
  expect(check(pin("A", 4, other), pin("B", 8)).value).toEqual(blocked("digestMismatch"));
  expect(check(pin("A", 5, other), pin("B", 8)).value).toEqual(blocked("digestMismatch"));
  expect(check(pin("A", 5), pin("B", 8, other)).value).toEqual(blocked("digestMismatch"));
  expect(check(pin("B", 8), pin("A", 5)).value).toEqual({ blockers: [], consistent: true, settled: true });
  expect(check(pin("A", 5), pin("A", 5)).code).toBe("InvalidRequest");
  expect(check(pin("A", 5, other.toUpperCase())).code).toBe("InvalidRequest");
  expect(check({ ...pin("A", 5), tx: "05" }).code).toBe("InvalidRequest");
});
