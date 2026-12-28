import type { Tx } from "@mayotray/host";

export const factsEngine = "mayotray.facts/1";

export type AtomVal =
  | { kind: "str"; value: string }
  | { kind: "int"; value: string }
  | { kind: "bool"; value: boolean }
  | { kind: "entity"; value: string };
export type AtomInput = AtomVal | string | number | bigint | boolean;
export type Fact = { predicate: string; args: AtomVal[] };
export type Term = { kind: "var"; name: string } | { kind: "const"; value: AtomVal };
export type AtomPattern = { predicate: string; args: Term[] };
export type Literal = { kind: "pos"; pattern: AtomPattern } | { kind: "neg"; pattern: AtomPattern };
export type ComparisonOp = "eq" | "ne" | "lt" | "lte" | "gt" | "gte";
export type Comparison = { left: Term; op: ComparisonOp; right: Term };
export type Rule = { id: string; head: AtomPattern; body: Literal[]; filters: Comparison[] };
export type Edit =
  | { op: "assert"; fact: Fact }
  | { op: "retract"; fact: Fact }
  | { op: "addRule"; rule: Rule }
  | { op: "removeRule"; id: string };
export type Snapshot = { engine: typeof factsEngine; schema: 1; tx: Tx; facts: Fact[]; rules: Rule[] };

export type Changes<T> = { added: T[]; removed: T[] };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedAssertions: Changes<Fact>;
  changedDerived: Changes<Fact>;
  changedRules: Changes<Rule>;
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type Binding = { name: string; value: AtomVal };
export type BindingRow = { bindings: Binding[] };
export type Query = { goal: Literal[]; select: string[]; filters?: Comparison[]; limit?: number | null };
export type QueryResult = { tx: Tx; rows: BindingRow[] };
export type Explanation =
  | { kind: "notDerived"; fact: Fact }
  | { kind: "asserted"; fact: Fact }
  | { kind: "derived"; fact: Fact; ruleId: string; premises: Explanation[] };
export type ExplanationResult = { tx: Tx; explanation: Explanation };
export type DerivedResult = { tx: Tx; facts: Fact[] };

export function proofDepth(proof: Explanation): number | null {
  if (proof.kind === "notDerived") return null;
  if (proof.kind === "asserted") return 0;
  return 1 + proof.premises.reduce((max, premise) => Math.max(max, proofDepth(premise) ?? 0), 0);
}

export function isInteger(value: unknown): value is string {
  if (typeof value !== "string" || !/^(0|-?[1-9][0-9]{0,18})$/.test(value)) return false;
  const n = BigInt(value);
  return String(n) === value && BigInt.asIntN(64, n) === n;
}

export function integer(value: number | bigint | string): Extract<AtomVal, { kind: "int" }> {
  if ((typeof value === "number" && !Number.isSafeInteger(value)) || !isInteger(String(value))) {
    throw new RangeError("Facts integers must be exact signed 64-bit values");
  }
  return { kind: "int", value: String(value) };
}

export function entity(value: string): Extract<AtomVal, { kind: "entity" }> {
  return { kind: "entity", value };
}

export function atom(value: AtomInput): AtomVal {
  if (typeof value === "string") return { kind: "str", value };
  if (typeof value === "boolean") return { kind: "bool", value };
  if (typeof value === "number" || typeof value === "bigint") return integer(value);
  return value;
}

export function fact(predicate: string, ...args: AtomInput[]): Fact {
  return { predicate, args: args.map(atom) };
}

export function variable(name: string): Extract<Term, { kind: "var" }> {
  return { kind: "var", name };
}

export function constant(value: AtomInput): Extract<Term, { kind: "const" }> {
  return { kind: "const", value: atom(value) };
}

export function pattern(predicate: string, ...args: (Term | AtomInput)[]): AtomPattern {
  return {
    predicate,
    args: args.map(arg => typeof arg === "object" && (arg.kind === "var" || arg.kind === "const") ? arg : constant(arg)),
  };
}

export function positive(pattern: AtomPattern): Extract<Literal, { kind: "pos" }> {
  return { kind: "pos", pattern };
}

export function negative(pattern: AtomPattern): Extract<Literal, { kind: "neg" }> {
  return { kind: "neg", pattern };
}

export function assertFact(fact: Fact): Extract<Edit, { op: "assert" }> {
  return { op: "assert", fact };
}

export function retractFact(fact: Fact): Extract<Edit, { op: "retract" }> {
  return { op: "retract", fact };
}

export function addRule({ filters = [], ...rule }: Omit<Rule, "filters"> & Partial<Pick<Rule, "filters">>):
  Extract<Edit, { op: "addRule" }> {
  return { op: "addRule", rule: { ...rule, filters } };
}

export function removeRule(id: string): Extract<Edit, { op: "removeRule" }> {
  return { op: "removeRule", id };
}
