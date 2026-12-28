export { createFacts, defaultContext, FactsRefusal } from "./client.js";
export type { Apply, Facts, FactsInfo, Transition, WasmSource } from "./client.js";
export { createDurableFacts } from "./durable.js";
export type { DurableFacts, DurableFactsOptions, DurableKitOptions, DurableMutationDiff } from "./durable.js";
export {
  addRule, assertFact, atom, constant, entity, fact, factsEngine, integer, negative, pattern, positive, proofDepth,
  removeRule, retractFact, variable,
} from "./model.js";
export type {
  AtomInput, AtomPattern, AtomVal, Binding, BindingRow, Changes, Comparison, ComparisonOp, DerivedResult,
  Edit, Explanation, ExplanationResult, Fact, Literal, Mutation, MutationDiff, Query, QueryResult, Rule, Snapshot, Term,
} from "./model.js";

export const factsWasmUrl = (() => {
  try { return new URL("./wasm/facts.wasm", import.meta.url); } catch { return undefined; }
})();
