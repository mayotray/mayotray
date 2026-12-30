import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createLink, LinkRefusal, linkWasmUrl } from "@mayotray/link";
import type { DeliveryRecord, Dependency, ElementRef, LinkSpec, Scalar } from "@mayotray/link";
import { tableWasmUrl } from "@mayotray/table";
import type { Revision } from "@mayotray/host";

assert(linkWasmUrl);
const link = createLink(readFileSync(linkWasmUrl));
const cell = (col: number): ElementRef => ({ sheetCell: { sheetId: 1, row: 1, col } });
const edge = (id: string, from: number, to: number): LinkSpec => ({
  id, source: { doc: "quote", element: cell(from) }, target: { doc: "quote", element: cell(to) },
  enabled: true, mode: "push", transform: "",
});
const rev = (tx: string): Revision => ({ tx, digest: tx.repeat(64), engine: "mayotray.sheet/1" });
const subscription: LinkSpec = { ...edge("ab", 1, 2), target: { doc: "report", element: cell(2) } };
const observedFixture = () => {
  const sourceRev = rev("4");
  const targetRev = rev("8");
  const lastApplied = { sourceRev, targetTx: targetRev.tx, targetRev };
  const state = link.recordDelivery({
    state: link.add(link.init(), subscription), linkId: "ab", sourceRev,
    outcome: { kind: "applied", targetTx: targetRev.tx, targetRev },
  });
  const ack = { state, linkId: "ab", sourceRev: rev("5"), changes: [{ element: cell(9) }] };
  return { ack, lastApplied, targetRev };
};

describe("packaged Link v1", () => {
  it("checks the discovered engine identity before returning a client", () => {
    expect(link.info()).toEqual({ abi: 1, schema: 1, engine: "mayotray.link/1" });
    const wasmUrl = tableWasmUrl;
    assert(wasmUrl);
    expect(() => createLink(readFileSync(wasmUrl))).toThrow(expect.objectContaining({ code: "EngineProtocol" }));
  });

  it("preflights a diamond with a formula dependency and refuses the back edge atomically", () => {
    const formula: Dependency[] = [{ doc: "quote", input: cell(2), output: cell(4) }];
    const diamond = [edge("a_b", 1, 2), edge("a_c", 1, 3), edge("c_d", 3, 4)];
    const original = link.init();
    const state = link.add(original, diamond, formula);
    expect(state.links).toEqual(diamond);
    expect(link.validate(state, formula)).toEqual({ schema: 1 });
    expect(link.linksTo(state, "quote")).toEqual(diamond);
    expect(link.linksFrom(state, "quote")).toEqual(diamond);
    expect(() => link.add(original, [...diamond.slice(0, 2), edge("d_a", 4, 1)], formula))
      .toThrow(expect.objectContaining({ code: "CycleDetected", details: { path: expect.arrayContaining(["~0", "d_a", "a_b"]) } }));
    expect(original).toEqual({ schema: 1, links: [], cursors: [] });
    const disabled = link.add(state, { ...edge("d_a", 4, 1), enabled: false }, formula);
    expect(disabled.links).toHaveLength(4);
    expect(() => link.setEnabled(disabled, "d_a", true, formula)).toThrow(LinkRefusal);
    expect(link.remove(disabled, "d_a")).toEqual(state);
    expect(link.selectorOverlaps({ sheetRange: { sheetId: 1, r1: 1, c1: 1, r2: 1, c2: 2 } }, cell(2))).toBe(true);
    expect(link.selectorOverlaps(cell(1), cell(2))).toBe(false);
  });

  it("round trips the scalar tags without coercion", () => {
    for (const scalar of [
      { kind: "blank" },
      { kind: "text", value: "#DIV/0!" },
      { kind: "errorCode", value: "#DIV/0!" },
      { kind: "bool", value: false },
      { kind: "floatBits", value: "8000000000000000" },
      { kind: "floatBits", value: "7ff8000000000001" },
      { kind: "i64Decimal", value: "-9223372036854775808" },
      { kind: "i64Decimal", value: "9223372036854775807" },
    ] satisfies Scalar[]) expect(link.validateScalar(scalar)).toEqual(scalar);
    expect(() => link.validateScalar({ kind: "i64Decimal", value: "9223372036854775808" })).toThrow(LinkRefusal);
    expect(() => link.validateScalar({ kind: "i64Decimal", value: "-0" })).toThrow(LinkRefusal);
  });

  it("acknowledges only a contiguous non-overlapping source change, preserving the delivery", () => {
    const { ack, lastApplied } = observedFixture();
    const observed = link.ackObserved(ack);
    expect(observed.cursors).toEqual([{ linkId: "ab", lastApplied, retry: null, observedThrough: ack.sourceRev }]);
    expect(ack.state.cursors[0]?.observedThrough).toBeUndefined();
    expect(link.ackObserved({ ...ack, state: observed })).toEqual(observed);
    expect(link.validate(observed)).toEqual({ schema: 1 });
    expect(link.staleTargets(observed, [{ doc: "quote", revision: ack.sourceRev }])).toEqual([]);
    expect(link.plan({
      state: observed, sourceDoc: "quote", sourceRev: rev("6"), changes: [{ element: cell(1) }],
    }).deliveries).toHaveLength(1);
    for (const override of [{ gap: true }, { changes: [{ element: cell(1) }] }, { sourceRev: rev("6") }]) {
      expect(() => link.ackObserved({ ...ack, ...override })).toThrow(expect.objectContaining({ code: "InvalidRequest" }));
    }
  });

  it("distinguishes an unobserved source from a settled cut or an effect without its cause", () => {
    const { ack, targetRev } = observedFixture();
    const state = link.ackObserved(ack);
    const source = { doc: "quote", tx: ack.sourceRev.tx, digest: ack.sourceRev.digest };
    const target = { doc: "report", tx: targetRev.tx, digest: targetRev.digest };
    expect(link.checkCut({ state: ack.state, members: [source, target] })).toEqual({
      consistent: true, settled: false, blockers: [{ linkId: "ab", reason: "unobserved" }],
    });
    expect(link.checkCut({ state, members: [target, source] })).toEqual({
      consistent: true, settled: true, blockers: [],
    });
    expect(link.checkCut({ state, members: [target, { doc: "quote", tx: "3", digest: rev("3").digest }] })).toEqual({
      consistent: false, settled: false, blockers: [{ linkId: "ab", reason: "sourceBehind" }],
    });
    expect(() => link.checkCut({ state, members: [source, source] }))
      .toThrow(expect.objectContaining({ code: "InvalidRequest" }));
  });

  it("processes complete large diffs through the last selector and keeps the frame and count limits", () => {
    const named = (key: string) => ({ named: { namespace: "mayotray.reconcile", key } });
    const sizes = [8194, 16_384, 40_962, 65_536];
    const changes = Array.from({ length: 65_536 }, (_, i) => ({ element: named(`item/${i}`) }));
    const specs = [...sizes.map(size => `item/${size - 1}`), "absent"].map((key, i) => ({
      ...subscription, id: `edge${i}`, source: { doc: "bank", element: named(key) },
    }));
    const state = link.add(link.init(), specs);
    const sourceRev = rev("0");
    for (const [index, size] of sizes.entries()) {
      const input = { state, sourceRev, changes: changes.slice(0, size) };
      const plan = link.plan({ ...input, sourceDoc: "bank" });
      expect(plan.deliveries.map(d => d.link.id)).toEqual(specs.slice(0, index + 1).map(spec => spec.id));
      expect(link.ackObserved({ ...input, linkId: "edge4" }).cursors[0]?.observedThrough).toEqual(sourceRev);
      expect(() => link.ackObserved({ ...input, linkId: `edge${index}` }))
        .toThrow(expect.objectContaining({ code: "InvalidRequest" }));
    }
    for (const overflow of [
      [...changes, { element: named("extra") }],
      Array(16_384).fill({ element: named("a".repeat(512)) }),
      Array(65_536).fill({ element: { sheetRange: { sheetId: 1, r1: 1, r2: 1, c1: 1, c2: 2 } } }),
    ]) {
      expect(() => link.plan({ state, sourceDoc: "bank", sourceRev, changes: overflow }))
        .toThrow(expect.objectContaining({ code: "LimitExceeded" }));
      expect(() => link.ackObserved({ state, linkId: "edge4", sourceRev, changes: overflow }))
        .toThrow(expect.objectContaining({ code: "LimitExceeded" }));
    }
    expect(() => link.projectSearchEvents({ sourceDoc: "bank", sourceRev, changes }))
      .toThrow(expect.objectContaining({ code: "LimitExceeded" }));
  }, 20_000);

  it("settles an overlap only with an explicit unchanged outcome and an identical, pinned target", () => {
    const { ack, lastApplied, targetRev } = observedFixture();
    const { sourceRev, state, linkId } = ack;
    const changes = [{ element: subscription.source.element }];
    expect(link.plan({ state, sourceDoc: "quote", sourceRev, changes }).deliveries).toHaveLength(1);
    const outcome = { kind: "unchanged", targetTx: targetRev.tx, targetRev } as const;
    const input = { linkId, state, sourceRev, outcome };
    expect(() => link.recordDelivery({ ...input, outcome: { ...outcome, kind: "applied" } }))
      .toThrow(expect.objectContaining({ code: "RegressiveDelivery" }));
    const next = link.recordDelivery(input);
    expect(next.cursors).toEqual([{ linkId, lastApplied, retry: null, observedThrough: sourceRev }]);
    expect(link.recordDelivery({ ...input, state: next })).toEqual(next);
    expect(link.plan({ state: next, sourceDoc: "quote", sourceRev, changes }).deliveries).toEqual([]);
    const members = [{ doc: "quote", tx: "5", digest: sourceRev.digest }, { doc: "report", tx: "8", digest: targetRev.digest }];
    expect(link.checkCut({ state: next, members }).settled).toBe(true);
    for (const invalid of [
      { kind: "unchanged", targetTx: "8" },
      { ...outcome, targetTx: "7", targetRev: rev("7") },
      { ...outcome, targetTx: "9", targetRev: rev("9") },
      { ...outcome, targetTx: "08" },
      { ...outcome, targetRev: { ...targetRev, digest: "f".repeat(64) } },
      { ...outcome, targetRev: { ...targetRev, engine: "mayotray.table/1" } },
      { ...outcome, requestId: "fake" },
    ]) {
      expect(() => link.recordDelivery({ ...input, outcome: invalid } as DeliveryRecord & { state: typeof state })).toThrow(LinkRefusal);
    }
  });

  it("records 1,024 ordered results atomically, including full receipts and late refusals", () => {
    const state = link.add(link.init(), Array.from({ length: 1024 }, (_, i) => ({ ...subscription, id: `link${i}` })));
    const sourceRev = rev("1"), targetRev = rev("2");
    const input = { sourceDoc: "quote", sourceRev, changes: [{ element: cell(1) }] };
    const plan = link.plan({ state, ...input });
    const deliveries: DeliveryRecord[] = plan.deliveries.toReversed().map(({ link: { id: linkId }, requestId }) => ({
      linkId, sourceRev, outcome: { kind: "applied", targetRev, targetTx: targetRev.tx, requestId, mappingVersion: "v1" },
    }));
    expect(deliveries).toHaveLength(1024);
    const next = link.recordDeliveries({ state, deliveries });
    expect(next.cursors.map(c => c.linkId)).toEqual(state.links.map(spec => spec.id));
    expect(next.cursors[0]?.lastApplied).toEqual({
      sourceRev, targetRev, targetTx: "2", requestId: plan.deliveries[0]?.requestId, mappingVersion: "v1",
    });
    expect(link.plan({ state: next, ...input }).deliveries).toEqual([]);
    expect(link.recordDeliveries({ state: next, deliveries })).toEqual(next);
    const first = deliveries[0]!;
    expect(() => link.recordDeliveries({ state, deliveries: [...deliveries, first] }))
      .toThrow(expect.objectContaining({ code: "LimitExceeded" }));
    expect(() => link.recordDeliveries({ state, deliveries: deliveries.with(-1, { ...first, linkId: "missing" }) }))
      .toThrow(expect.objectContaining({ code: "UnknownLink" }));
    expect(() => link.recordDeliveries({ state, deliveries: deliveries.with(-1, { ...first, sourceRev: rev("0") }) }))
      .toThrow(expect.objectContaining({ code: "RegressiveDelivery" }));
    expect(() => link.recordDeliveries({ state, deliveries: deliveries.with(-1, {
      ...deliveries.at(-1)!, sourceRev: { ...sourceRev, digest: "b".repeat(64) },
    }) })).toThrow(expect.objectContaining({ code: "RevisionMismatch" }));
    expect(state.cursors).toEqual([]);
  });
});
