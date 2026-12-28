import { canonical, encodeSortableKey, EngineError, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { factsEngine, isInteger } from "./model.js";
import type { AtomPattern, AtomVal, Binding, Comparison, Explanation, Fact, Literal, MutationDiff, Rule, Snapshot, Term } from "./model.js";

export function check(valid: unknown): asserts valid {
  if (!valid) throw new EngineError("EngineProtocol");
}

export function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function tx(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) &&
    !/[^0-9]/.test(value) && (value.length < 20 || value <= "18446744073709551615");
}

export function list<T>(value: unknown, guard: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(guard);
}

function atom(value: unknown): value is AtomVal {
  if (!fields(value, "kind", "value")) return false;
  switch (value.kind) {
    case "str":
    case "entity": return typeof value.value === "string";
    case "bool": return typeof value.value === "boolean";
    case "int": return isInteger(value.value);
    default: return false;
  }
}

export function fact(value: unknown): value is Fact {
  return fields(value, "args", "predicate") && typeof value.predicate === "string" && list(value.args, atom);
}

function term(value: unknown): value is Term {
  return (fields(value, "kind", "name") && value.kind === "var" && typeof value.name === "string") ||
    (fields(value, "kind", "value") && value.kind === "const" && atom(value.value));
}

function pattern(value: unknown): value is AtomPattern {
  return fields(value, "args", "predicate") && typeof value.predicate === "string" && list(value.args, term);
}

function literal(value: unknown): value is Literal {
  return fields(value, "kind", "pattern") && (value.kind === "pos" || value.kind === "neg") && pattern(value.pattern);
}

const comparisons = new Set<unknown>(["eq", "ne", "lt", "lte", "gt", "gte"]);

function comparison(value: unknown): value is Comparison {
  return fields(value, "left", "op", "right") && term(value.left) && comparisons.has(value.op) && term(value.right);
}

function rule(value: unknown): value is Rule {
  return fields(value, "body", "filters", "head", "id") && typeof value.id === "string" &&
    pattern(value.head) && list(value.body, literal) && list(value.filters, comparison);
}

type Meta = Omit<Snapshot, "facts" | "rules">;

function metadata(value: Record<string, unknown>): value is Meta & Record<string, unknown> {
  return value.engine === factsEngine && value.schema === 1 && tx(value.tx);
}

export function snapshot(value: unknown): value is Snapshot {
  return fields(value, "engine", "schema", "tx", "facts", "rules") &&
    metadata(value) && list(value.facts, fact) && list(value.rules, rule);
}

function changes(value: unknown, guard: (item: unknown) => boolean): boolean {
  return fields(value, "added", "removed") &&
    Array.isArray(value.added) && value.added.every(guard) && Array.isArray(value.removed) && value.removed.every(guard);
}

export function diff(value: unknown): value is MutationDiff {
  return fields(value, "baseTx", "tx", "v", "changedAssertions", "changedDerived", "changedRules") &&
    value.v === 1 && tx(value.baseTx) && tx(value.tx) &&
    changes(value.changedAssertions, fact) && changes(value.changedDerived, fact) && changes(value.changedRules, rule);
}

export function binding(value: unknown): value is Binding {
  return fields(value, "name", "value") && typeof value.name === "string" && atom(value.value);
}

export function explanation(value: unknown): value is Explanation {
  if (fields(value, "kind", "fact")) {
    return (value.kind === "asserted" || value.kind === "notDerived") && fact(value.fact);
  }
  return fields(value, "kind", "fact", "premises", "ruleId") && value.kind === "derived" &&
    fact(value.fact) && typeof value.ruleId === "string" && list(value.premises, explanation);
}

function factKey(value: Fact): string {
  return encodeSortableKey([{ kind: "str", value: value.predicate }, ...value.args]);
}

function ruleKey(value: Rule): string {
  return encodeSortableKey([{ kind: "str", value: value.id }]);
}

export function toRows({ facts, rules, ...meta }: Snapshot): Row[] {
  return [
    ...facts.map(value => ({ relation: "fact", key: factKey(value), body: canonical(value) })),
    { relation: "meta", key: "[]", body: canonical(meta) },
    ...rules.map(value => ({ relation: "rule", key: ruleKey(value), body: canonical(value) })),
  ];
}

function ordered<T>(values: [string, T][]): T[] {
  return values.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value], i) => {
    checkRows(i === 0 || values[i - 1]![0] !== key);
    return value;
  });
}

function checkRows(valid: unknown): asserts valid {
  if (!valid) throw new TypeError("Invalid Facts storage rows");
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Meta | undefined;
  const facts: [string, Fact][] = [];
  const rules: [string, Rule][] = [];
  for (const { relation, key, body } of rows) {
    const value = parseCanonical(body);
    switch (relation) {
      case "meta":
        checkRows(meta === undefined && key === "[]" && fields(value, "engine", "schema", "tx") && metadata(value));
        meta = value;
        break;
      case "fact":
        checkRows(fact(value) && factKey(value) === key);
        facts.push([key, value]);
        break;
      case "rule":
        checkRows(rule(value) && ruleKey(value) === key);
        rules.push([key, value]);
        break;
      default:
        throw new TypeError("Invalid Facts storage relation");
    }
  }
  checkRows(meta !== undefined);
  return { ...meta, facts: ordered(facts), rules: ordered(rules) };
}
