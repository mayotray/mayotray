import { describe, expect, it } from "vitest";
import { canonical, loadEngine, type LocalFinding } from "@mayotray/host";
import { createLink, LinkRefusal, type EvaluatePolicyInput, type LinkPolicy, type LinkSpec, type Scalar } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";

const wasm = loadLinkWasm();
const client = createLink(wasm);
const cell = (col: number) => ({ sheetCell: { sheetId: 1, row: 1, col } });
const slot = (name: string) => ({ named: { namespace: "mayotray.slides", key: `slot/${name}` } });
const link: LinkSpec = {
  id: "amount", source: { doc: "source", element: cell(1) }, target: { doc: "deck", element: slot("check") },
  enabled: true, mode: "push", transform: "currency:USD",
};
const integer = (value: string): Scalar => ({ kind: "i64Decimal", value });
const bits = (value: string): Scalar => ({ kind: "floatBits", value });
const input: EvaluatePolicyInput = {
  link, source: integer("12"), output: { kind: "text", value: "USD 12.00" }, findings: [], policy: {},
};
const row: LocalFinding = {
  severity: "warning", issuer: "mayotray.sheet", code: "FormulaReadsEmpty",
  causeKey: "sheet:reads:1:1:1:2", subject: cell(1),
};

describe("policy decisions in the Link guest", () => {
  it("validates both stages up front without accepting unknown rules, lossy bounds or nulls", () => {
    const valid = { onError: "hold", onWarning: "pass", expect: { min: "0", max: "10.50", required: false } } as const;
    expect(client.validatePolicy(valid)).toEqual(valid);
    for (const bad of [
      { onError: "blok" }, { onWarning: null }, { refuseOnError: true }, { expect: null },
      { expect: { type: "num" } }, { expect: { min: 1 } }, { expect: { max: undefined } },
      { expect: { min: "9007199254740993", max: "9007199254740992" } },
      { expect: { type: "error", required: true } }, { expectOutput: { type: "text", min: "0" } },
      { expectOutput: { maximum: "1" } }, { expectOutput: { required: "true" } },
      ...["01", "-0", "-0.0", "+1", "1e2", "1.", "NaN", "Infinity", " 2", "0." + "0".repeat(28) + "1",
        "79228162514264337593543950336"].map(max => ({ expect: { max } })),
    ]) {
      const policy = bad as LinkPolicy;
      expect(() => client.validatePolicy(policy)).toThrow(LinkRefusal);
      expect(() => client.evaluatePolicy({ ...input, policy })).toThrow(LinkRefusal);
    }
  });

  it("checks source units independently of output and agrees with the raw ABI", () => {
    const policy: LinkPolicy = { expect: { type: "number", min: "0" }, expectOutput: { type: "text" }, onError: "block" };
    expect(client.evaluatePolicy({ ...input, policy })).toEqual({ action: "pass", good: true, findings: [], sourceIndexes: [] });
    const request = { ...input, policy: { ...policy, expect: { max: "11" }, expectOutput: { type: "integer" as const } } };
    const before = canonical(request);
    const result = client.evaluatePolicy(request);
    expect(result).toMatchObject({ action: "block", good: false, sourceIndexes: [null, null] });
    expect(result.findings.map(item => item.causeKey)).toEqual(["link:amount:source:OutOfRange", "link:amount:output:TypeMismatch"]);
    const engine = loadEngine(wasm, { engine: "mayotray.link/1" });
    expect(engine.run({ v: 1, op: "link.evaluatePolicy", ...request })).toMatchObject({ ok: true, value: result });
    expect(client.evaluatePolicy(request)).toEqual(result);
    expect(canonical(request)).toBe(before);
  });

  it("compares exact signed i64 values, subnormals and fractional limits without float rounding", () => {
    const within = (source: Scalar, min: string, max: string) =>
      client.evaluatePolicy({ ...input, source, policy: { expect: { min, max } } });
    for (const value of ["9007199254740993", "-9007199254740993", "9223372036854775807", "-9223372036854775808"]) {
      expect(within(integer(value), value, value).good).toBe(true);
      expect(within(integer(value), "-9007199254740992", "9007199254740992")).toMatchObject({
        action: "pass", good: false, findings: [{ code: "OutOfRange", detail: value }], sourceIndexes: [null],
      });
    }
    expect(within(integer("9007199254740993"), "9007199254740992.999", "9007199254740993.001").good).toBe(true);
    expect(within(bits("4340000000000000"), "9007199254740993", "9223372036854775807").good).toBe(false);
    for (const [boundary, inside, outside, limit] of [
      ["3fb999999999999a", "3fb9999999999999", "3fb999999999999b", "0.1"],
      ["3fd3333333333333", "3fd3333333333332", "3fd3333333333334", "0.3"],
      ["3ff199999999999a", "3ff1999999999999", "3ff199999999999b", "1.1"],
      ["3fd28f5c28f5c28f", "3fd28f5c28f5c28e", "3fd28f5c28f5c290", "0.29"],
    ] as const) {
      const negative = (value: string) => bits(value.replace(/^3/, "b"));
      expect(within(bits(boundary), limit, limit).good).toBe(true);
      expect(within(negative(boundary), `-${limit}`, `-${limit}`).good).toBe(true);
      expect(within(bits(inside), "0", limit).good).toBe(true);
      expect(within(bits(outside), "0", limit).good).toBe(false);
      expect(within(negative(outside), `-${limit}`, "0").good).toBe(false);
    }
    expect(within(bits("3fe0000000000000"), "0.5", "0.5").good).toBe(true);
    expect(within(bits("0000000000000001"), "0", "0").good).toBe(false);
    expect(within(bits("8000000000000000"), "0", "0").good).toBe(true);
    expect(within(bits("7fefffffffffffff"), "0", "79228162514264337593543950335").good).toBe(false);
    for (const value of ["7ff0000000000000", "fff0000000000000", "7ff8000000000000", "fff0000000000001"]) {
      for (const field of ["source", "output"]) {
        expect(() => client.evaluatePolicy({ ...input, [field]: bits(value) })).toThrow(LinkRefusal);
      }
    }
  });

  it("distinguishes optional blanks, empty text, type mismatches and tagged errors", () => {
    const check = (source: Scalar, policy: LinkPolicy) => client.evaluatePolicy({ ...input, source, policy });
    expect(check({ kind: "blank" }, { expect: { type: "number" } }).good).toBe(true);
    expect(check({ kind: "text", value: "" }, { expect: { type: "text" } }).good).toBe(true);
    const error = { kind: "errorCode", value: "#DIV/0!" } as const;
    for (const missing of [{ kind: "blank" }, { kind: "text", value: "" }, error] satisfies Scalar[]) {
      expect(check(missing, { expect: { required: true } }).findings[0]?.code).toBe("Required");
    }
    expect(check(error, { onError: "hold", expect: { type: "error" } })).toMatchObject({
      action: "hold", good: false, findings: [{ code: "ScalarError" }],
    });
    expect(check({ kind: "bool", value: false }, { expect: { type: "bool", required: true } }).good).toBe(true);
    expect(check({ kind: "text", value: "5" }, { expect: { max: "10" } }).findings[0]?.code).toBe("TypeMismatch");
    expect(check(bits("3fe0000000000000"), { expect: { type: "integer" } }).findings[0]?.code).toBe("TypeMismatch");
    expect(check(bits("4028000000000000"), { expect: { type: "integer" } }).good).toBe(true);
  });

  it("preserves multiple causes, uses strongest action and projects only related selectors across hops", () => {
    const findings: LocalFinding[] = [
      { ...row, causeKey: "ignored", subject: cell(9) },
      { ...row, parents: ["p1", "p2"], root: "p1" },
      { ...row, causeKey: "indirect", subject: cell(4) },
    ];
    const dependencies = [
      { doc: "other", input: cell(9), output: cell(1) },
      { doc: "source", input: { sheetRange: { sheetId: 1, c1: 3, c2: 4, r1: 1, r2: 1 } }, output: cell(2) },
      { doc: "source", input: cell(2), output: cell(1) },
    ];
    const request = { ...input, findings, dependencies, policy: { expect: { max: "10" } } };
    const first = client.evaluatePolicy(request);
    expect(first).toMatchObject({ action: "pass", good: false, sourceIndexes: [1, 2, null] });
    expect(first.findings[0]?.parents).toEqual([row.causeKey]);
    expect(first.findings[0]?.root).toBe("p1");
    for (const result of first.findings) {
      expect(result.subject).toEqual({ resource: { namespace: "mayotray.slides", segments: ["slot", "check"] } });
      expect(result.affectedSelectors).toEqual([slot("check")]);
    }
    const mixed = (onError: "pass" | "block", onWarning: "hold" | "block") => client.evaluatePolicy({
      ...request, policy: { ...request.policy, onWarning, onError },
    });
    expect(mixed("pass", "hold").action).toBe("hold");
    expect(mixed("block", "hold").action).toBe("block");
    expect(mixed("pass", "block").action).toBe("block");
    const second = client.evaluatePolicy({
      ...input, findings: first.findings, policy: { onError: "block" },
      link: { ...link, id: "next", source: link.target, target: { doc: "report", element: cell(3) } },
    });
    expect(second).toMatchObject({ action: "block", good: false, sourceIndexes: [0, 1, 2] });
    expect(second.findings[0]?.root).toBe("p1");
    expect(second.findings[2]).toMatchObject({
      code: "OutOfRange", parents: [first.findings[2]?.causeKey], root: first.findings[2]?.causeKey, subject: cell(3),
    });
  });

  it("routes display locations via explicit slot selectors and resolves sheet names case-insensitively", () => {
    const location: LocalFinding = {
      issuer: "mayotray.slides", severity: "error", code: "text_overflow", causeKey: "overflow:cover:headline",
      subject: { resource: { namespace: "mayotray.slides", segments: ["slides", "cover", "elements", "headline"] } },
      affectedSelectors: [slot("check")],
    };
    const route = (element: LinkSpec["source"]["element"], finding: LocalFinding) => client.evaluatePolicy({
      ...input, findings: [finding], link: { ...link, source: { doc: "source", element } }, policy: { onError: "block" },
    });
    expect(route(slot("check"), location).action).toBe("block");
    expect(route(slot("other"), location).action).toBe("pass");
    expect(route(cell(1), { ...location, subject: { document: {} }, affectedSelectors: [] }).action).toBe("block");
    expect(route({ sheetName: { name: "price" } }, { ...row, subject: { sheetName: { name: "PRICE" } } }))
      .toMatchObject({ action: "pass", good: true, sourceIndexes: [0] });
  });

  it("fails closed on malformed selectors, duplicate causes and exceeded input or output bounds", () => {
    const rows = Array.from({ length: 1024 }, (_, i) => ({ ...row, causeKey: `key:${i}` }));
    expect(client.evaluatePolicy({ ...input, findings: rows }).findings).toHaveLength(1024);
    for (const invalid of [
      { findings: [row, row] },
      { findings: [{ ...row, subject: cell(16_385) }] },
      { findings: [{ ...row, subject: { document: { reserved: null } } }] },
      { findings: [{ ...row, root: null }] },
      { dependencies: null },
      { dependencies: [{ doc: "other", input: cell(0), output: cell(1) }] },
      { findings: [...rows, row] },
      { findings: rows, policy: { expect: { max: "10" } } },
      { findings: [{ ...row, parents: Array.from({ length: 17 }, (_, i) => `p:${i}`) }] },
    ]) {
      expect(() => client.evaluatePolicy({ ...input, ...invalid } as EvaluatePolicyInput)).toThrow(LinkRefusal);
    }
  });

  it("acknowledges a held revision without inventing an application and resumes on a later pass", () => {
    const rev = (tx: string) => ({ tx, engine: "mayotray.sheet/1", digest: tx.repeat(64) });
    const targetRev = { ...rev("3"), engine: "mayotray.slides/1" };
    const initial = client.add(client.init(), link);
    const state = client.recordDelivery({
      state: initial, linkId: link.id, sourceRev: rev("1"),
      outcome: { kind: "applied", targetTx: "3", targetRev, requestId: "delivered", mappingVersion: "v1" },
    });
    const ack = { linkId: link.id, sourceRev: rev("2") };
    expect(() => client.ackHeld({ ...ack, state: initial })).toThrow(LinkRefusal);
    const held = client.ackHeld({ ...ack, state });
    expect(held.cursors[0]?.lastApplied).toEqual(state.cursors[0]?.lastApplied);
    expect(held.cursors[0]?.observedThrough).toEqual(ack.sourceRev);
    expect(client.ackHeld({ ...ack, state: held })).toEqual(held);
    expect(client.reopen({ ...ack, state: held })).toEqual(state);
    expect(() => client.reopen({ ...ack, state })).toThrow(LinkRefusal);
    expect(client.checkCut({ state: held, members: [
      { doc: "source", tx: "2", digest: rev("2").digest }, { doc: "deck", tx: "3", digest: targetRev.digest },
    ] }).settled).toBe(true);
    expect(client.plan({ state: held, sourceDoc: "source", sourceRev: rev("2"), changes: [{ element: cell(1) }] }).deliveries).toEqual([]);
    const recovered = client.recordDelivery({
      state: held, linkId: link.id, sourceRev: rev("3"),
      outcome: { kind: "applied", targetTx: "4", targetRev: { ...targetRev, tx: "4", digest: "4".repeat(64) } },
    });
    expect(recovered.cursors[0]?.observedThrough).toBeUndefined();
    expect(recovered.cursors[0]?.lastApplied?.sourceRev).toEqual(rev("3"));
  });
});
