import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  addRule, assertFact, atom, constant, createFacts, entity, fact, FactsRefusal, factsWasmUrl, integer,
  negative, pattern, positive, proofDepth, removeRule, variable,
} from "@mayotray/facts";

const wasmUrl = factsWasmUrl;
assert(wasmUrl);
const bytes = readFileSync(wasmUrl);
const learner = createFacts(bytes);
const x = variable("X");
const y = variable("Y");
const z = variable("Z");

it("ships the public, import-free Wasm asset and accepts bytes or a compiled module", () => {
  expect(wasmUrl.href).toBe(import.meta.resolve("@mayotray/facts/wasm/facts.wasm"));
  const module = new WebAssembly.Module(bytes);
  expect(WebAssembly.Module.imports(module)).toEqual([]);
  expect(createFacts(module).info()).toEqual({
    abi: 1, kit: "mayotray.facts", schema: 1,
    capabilities: ["apply", "derived", "explain", "fork", "init", "query", "transition", "validate"], hooks: [],
  });
  expect(learner.validate(learner.init())).toEqual({ tx: "0" });
});

it("keeps exact int64, entity, string, and boolean values distinct and ordered", () => {
  const values = [
    atom("a"), integer("-9223372036854775808"), integer(-10), integer(2), integer(10),
    integer(9223372036854775807n), atom(false), entity("a"),
  ];
  const { state } = learner.apply({
    ...learner.init(),
    edits: [...values].reverse().map(value => assertFact(fact("score", value))),
  });
  const query = { state, goal: [positive(pattern("score", x))], select: ["X"] };
  expect(learner.query(query)).toEqual({
    tx: "1", rows: values.map(value => ({ bindings: [{ name: "X", value }] })),
  });
  expect(learner.query({
    ...query, filters: [
      { left: x, op: "gte", right: constant(2) },
      { left: x, op: "lte", right: constant(10) },
    ], limit: 1,
  }).rows).toEqual([{ bindings: [{ name: "X", value: integer(2) }] }]);
  expect(() => integer(9007199254740992)).toThrow(RangeError);
  expect(() => integer(9223372036854775808n)).toThrow(RangeError);
  expect(() => integer("02")).toThrow(RangeError);
  expect(() => integer("2\n")).toThrow(RangeError);
});

it("reuses the same recursive witness across equivalent edit orders and removes unsupported conclusions", () => {
  const a = entity("a"), b = entity("b"), c = entity("c");
  const edgeAB = fact("edge", a, b), edgeBC = fact("edge", b, c);
  const reachableAC = fact("reachable", a, c), reachableBC = fact("reachable", b, c);
  const edits = [
    assertFact(edgeAB), assertFact(edgeBC),
    addRule({ id: "base", head: pattern("reachable", x, y), body: [positive(pattern("edge", x, y))] }),
    addRule({
      id: "step", head: pattern("reachable", x, z),
      body: [positive(pattern("edge", x, y)), positive(pattern("reachable", y, z))],
    }),
  ];
  const genesis = learner.init();
  const { state, diff } = learner.apply({ ...genesis, edits });
  expect(learner.apply({ ...genesis, edits: [...edits].reverse() })).toEqual({ state, diff });
  expect(state.facts).toEqual([edgeAB, edgeBC]);
  expect(diff.changedDerived).toEqual({
    added: [fact("reachable", a, b), reachableAC, reachableBC], removed: [],
  });
  expect(learner.explain({ state, fact: reachableAC })).toEqual({
    tx: "1",
    explanation: {
      kind: "derived", fact: reachableAC, ruleId: "step",
      premises: [
        { kind: "asserted", fact: edgeAB },
        { kind: "derived", fact: reachableBC, ruleId: "base", premises: [{ kind: "asserted", fact: edgeBC }] },
      ],
    },
  });
  const next = learner.apply({ state, edits: [removeRule("step")] });
  expect(next.diff.changedDerived.removed).toEqual([reachableAC]);
  expect(learner.explain({ state: next.state, fact: reachableAC }).explanation).toEqual({
    kind: "notDerived", fact: reachableAC,
  });
  expect(learner.transition({ state: next.state, target: state }).state).toEqual({ ...state, tx: "3" });
  expect(learner.fork({ state }).state).toEqual({ ...state, tx: "0" });
});

it("reports absent negative premises and invalidates the witness when they become true", () => {
  const alice = entity("alice");
  const member = fact("member", alice);
  const blocked = fact("blocked", alice);
  const eligible = fact("eligible", alice);
  const { state, diff } = learner.apply({
    ...learner.init(),
    edits: [
      assertFact(member), assertFact(member),
      addRule({
        id: "screen", head: pattern("eligible", x),
        body: [positive(pattern("member", x)), negative(pattern("blocked", x))],
      }),
    ],
  });
  expect(diff.changedAssertions.added).toEqual([member]);
  expect(learner.explain({ state, fact: eligible }).explanation).toEqual({
    kind: "derived", ruleId: "screen", fact: eligible,
    premises: [{ kind: "asserted", fact: member }, { kind: "notDerived", fact: blocked }],
  });
  const next = learner.apply({ state, edits: [assertFact(blocked)] });
  expect(next.diff.changedDerived.removed).toEqual([eligible]);
  expect(learner.derived(next)).toEqual({ tx: "2", facts: [] });
  expect(learner.derived(learner.apply({ state, edits: [assertFact(eligible)] })).facts).toEqual([]);
});

it("prefers a shorter competing witness even when the longer rule sorts first", () => {
  const seed = fact("seed", "a");
  const result = fact("result", "a");
  const initial = learner.apply({
    ...learner.init(),
    edits: [
      assertFact(seed),
      addRule({ id: "middle", head: pattern("middle", x), body: [positive(pattern("seed", x))] }),
      addRule({ id: "a_long", head: pattern("result", x), body: [positive(pattern("middle", x))] }),
    ],
  });
  const long = learner.explain({ state: initial.state, fact: result }).explanation;
  expect(long).toMatchObject({ kind: "derived", ruleId: "a_long" });
  expect(proofDepth(long)).toBe(2);
  const { state } = learner.apply({
    state: initial.state,
    edits: [addRule({ id: "z_short", head: pattern("result", x), body: [positive(pattern("seed", x))] })],
  });
  const short = learner.explain({ state, fact: result }).explanation;
  expect(short).toEqual({
    kind: "derived", fact: result, ruleId: "z_short", premises: [{ kind: "asserted", fact: seed }],
  });
  expect(proofDepth(short)).toBe(1);
  expect(proofDepth(learner.explain({ state, fact: seed }).explanation)).toBe(0);
  expect(proofDepth(learner.explain({ state, fact: fact("missing") }).explanation)).toBeNull();
});

it("projects distinct results, supports existence queries, and applies a limit after ordering", () => {
  const result = learner.apply({
    ...learner.init(),
    edits: [fact("visit", "b", 1), fact("visit", "a", 2), fact("visit", "a", 1)].map(assertFact),
  });
  const query = { state: result.state, goal: [positive(pattern("visit", x, y))], select: ["X"] };
  expect(learner.query(query).rows).toEqual(["a", "b"].map(value => ({ bindings: [{ name: "X", value: atom(value) }] })));
  expect(learner.query({ ...query, limit: 1 }).rows).toEqual([{ bindings: [{ name: "X", value: atom("a") }] }]);
  expect(learner.query({ ...query, limit: 0 }).rows).toEqual([]);
  expect(learner.query({ ...query, select: [] }).rows).toEqual([{ bindings: [] }]);
});

it("refuses unsafe rules, negative cycles, arity mistakes, and stale revisions without partial changes", () => {
  const { state } = learner.init();
  const invalid = learner.apply.bind(learner, {
    state,
    edits: [
      assertFact(fact("member", "a")),
      addRule({
        id: "unsafe", head: pattern("eligible", x), body: [negative(pattern("blocked", x))],
      }),
    ],
  });
  expect(invalid).toThrow(FactsRefusal);
  expect(invalid).toThrow(expect.objectContaining({ code: "UnsafeRule", details: { editIndex: 1, variable: "X" } }));
  expect(() => learner.apply({
    state,
    edits: [addRule({ id: "cycle", head: pattern("p"), body: [negative(pattern("p"))] })],
  })).toThrow(expect.objectContaining({ code: "Unstratifiable", details: { editIndex: 0, predicates: ["p"] } }));
  expect(() => learner.apply({
    state, edits: [assertFact(fact("p")), assertFact(fact("p", true))],
  })).toThrow(expect.objectContaining({ code: "ArityMismatch", details: { editIndex: 1, predicate: "p" } }));
  expect(() => learner.apply({ state, baseTx: "1", edits: [] })).toThrow(
    expect.objectContaining({ code: "Conflict", details: { headTx: "0" } }),
  );
  expect(() => learner.apply({ state, edits: Array(4097).fill(assertFact(fact("p"))) })).toThrow(
    expect.objectContaining({ code: "LimitExceeded" }),
  );
  expect(state.facts).toEqual([]);
  expect(learner.validate({ state })).toEqual({ tx: "0" });
});
