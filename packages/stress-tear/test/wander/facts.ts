import {
  addRule, assertFact, createFacts, fact, negative, pattern, positive, removeRule, retractFact, variable,
  type Edit, type Explanation, type Fact, type Rule,
} from "@mayotray/facts";
import { loadFactsWasm } from "@mayotray/facts/node";
import { canonical } from "@mayotray/host";
import { ctx, same, type Scenario } from "./oracle.js";

const x = variable("X"), y = variable("Y"), z = variable("Z");
const rules = [
  addRule({ id: "base", head: pattern("reach", x, y), body: [positive(pattern("edge", x, y))] }).rule,
  addRule({ id: "step", head: pattern("reach", x, z),
    body: [positive(pattern("edge", x, y)), positive(pattern("reach", y, z))] }).rule,
  addRule({ id: "screen", head: pattern("visible", x, y),
    body: [positive(pattern("reach", x, y)), negative(pattern("blocked", y))] }).rule,
  addRule({ id: "direct", head: pattern("visible", x, y),
    body: [positive(pattern("edge", x, y)), negative(pattern("blocked", y))] }).rule,
];
const who = (n: number) => "abc"[n % 3]!;

function delta<T>(before: readonly T[], after: readonly T[]) {
  function except(a: readonly T[], b: readonly T[]) {
    const keys = new Set(b.map(canonical));
    return a.filter(entry => !keys.has(canonical(entry)));
  }
  return { added: except(after, before), removed: except(before, after) };
}

export const facts: Scenario = {
  start(plant) {
    const compiled = new WebAssembly.Module(loadFactsWasm());
    const warm = createFacts(compiled);
    let state = warm.init({ ctx }).state;
    let previous = state;
    let priorDerived: Fact[] = [];
    const assertions = new Map<string, Fact>();
    const active = new Map<string, Rule>();
    const proofCache = new Map<string, Explanation>();
    return ([op, a, b, c]) => {
      let edit: Edit;
      const which = op % 6;
      if (which >= 4) {
        const rule = rules[a % rules.length]!;
        if (active.has(rule.id)) {
          active.delete(rule.id);
          edit = removeRule(rule.id);
        } else {
          active.set(rule.id, rule);
          edit = { op: "addRule", rule };
        }
      } else {
        const entry = which < 2 ? fact("edge", who(a), who(b)) : fact("blocked", who(a));
        const key = canonical(entry);
        if (which % 2 === 0) {
          assertions.set(key, entry);
          edit = assertFact(entry);
        } else {
          assertions.delete(key);
          edit = retractFact(entry);
        }
      }
      const live = warm.apply({ state, ctx, edits: [edit] });
      state = live.state;
      const cold = createFacts(structuredClone(compiled));
      const rebuilt = {
        ...cold.apply({
          ...cold.init({ ctx }), ctx,
          edits: [
            ...Array.from(active.values(), rule => ({ op: "addRule", rule }) as const),
            ...Array.from(assertions.values(), assertFact),
          ].reverse(),
        }).state,
        tx: String(BigInt(previous.tx) + 1n),
      };
      const expected = cold.derived({ state: rebuilt });
      const actual = warm.derived({ state });
      same("facts canonical snapshot", canonical(state), canonical(rebuilt));
      same("facts full fixpoint", actual, expected);
      const changedDerived = delta(priorDerived, expected.facts);
      same("facts mutation diff", live.diff, {
        v: 1, baseTx: previous.tx, tx: rebuilt.tx, changedDerived,
        changedAssertions: delta(previous.facts, rebuilt.facts),
        changedRules: delta(previous.rules, rebuilt.rules),
      });
      const probe = fact(c % 2 ? "reach" : "visible", who(b), who(c));
      for (const target of [...expected.facts, ...changedDerived.removed, probe]) {
        const key = canonical(target);
        const current = warm.explain({ state, fact: target }).explanation;
        const cached = proofCache.get(key);
        const proof = plant && cached?.kind === "derived" ? cached : current;
        if (plant) proofCache.set(key, proof);
        same("facts explain proof", proof, cold.explain({ state: rebuilt, fact: target }).explanation);
      }
      previous = rebuilt;
      priorDerived = expected.facts;
    };
  },
};
