import { EngineError } from "@mayotray/host";
import type {
  Document, Facet, FacetBucket, FacetResult, FacetValue, Highlight, Hit, MutationDiff, QueryResult,
  SearchChange, SearchConfig, Snapshot,
} from "./types.js";

export const kitId = "mayotray.search";
export const engineId = "mayotray.search/1";

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

export function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed();
}

function name(value: unknown): value is string {
  return text(value) && value.length > 0;
}

export function nat(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function list<T>(value: unknown, item: (entry: unknown) => entry is T): value is T[] {
  return Array.isArray(value) && value.every(item);
}

export function compareUtf8(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length;) {
    const left = a.codePointAt(i)!;
    const right = b.codePointAt(i)!;
    if (left !== right) return left - right;
    i += left > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

function ordered<T>(values: readonly T[], compare: (a: T, b: T) => number): boolean {
  for (let i = 1; i < values.length; i++) {
    if (compare(values[i - 1]!, values[i]!) >= 0) return false;
  }
  return true;
}

export function tx(value: unknown): value is string {
  return text(value) && value.length > 0 && value.length <= 20 && !/[^0-9]/.test(value) &&
    (value === "0" || value[0] !== "0") && (value.length < 20 || value <= "18446744073709551615");
}

function i64(value: unknown): value is string {
  if (!text(value) || value.length > 20 || !/^-?[0-9]+$/.test(value)) return false;
  const integer = BigInt(value);
  return String(integer) === value && BigInt.asIntN(64, integer) === integer;
}

function facetValue(value: unknown): value is FacetValue {
  if (!fields(value, "kind", "value")) return false;
  switch (value.kind) {
    case "string":
    case "keyword":
      return text(value.value);
    case "i64":
      return i64(value.value);
    case "bool":
      return typeof value.value === "boolean";
    default:
      return false;
  }
}

export function config(value: unknown): value is SearchConfig {
  return fields(value, "weights", "stopWords") && fields(value.weights, "title", "body", "tags") &&
    [value.weights.title, value.weights.body, value.weights.tags].every(weight => nat(weight) && weight >= 1 && weight <= 32) &&
    list(value.stopWords, name) && ordered(value.stopWords, compareUtf8);
}

export function document(value: unknown): value is Document {
  return fields(value, "id", "title", "body", "tags", "facets") &&
    name(value.id) && text(value.title) && text(value.body) && text(value.tags) &&
    list(value.facets, (facet): facet is Facet =>
      fields(facet, "name", "value") && name(facet.name) && facetValue(facet.value)) &&
    ordered(value.facets, (a, b) => compareUtf8(a.name, b.name));
}

export function metadata(value: unknown): value is Pick<Snapshot, "engine" | "schema" | "tx"> {
  return fields(value, "engine", "schema", "tx") && value.engine === engineId && value.schema === 1 && tx(value.tx);
}

export function snapshot(value: unknown): value is Snapshot {
  if (!fields(value, "engine", "schema", "tx", "search_config", "search_documents")) return false;
  const { search_config, search_documents, ...meta } = value;
  return metadata(meta) && config(search_config) && list(search_documents, document) &&
    ordered(search_documents, (a, b) => compareUtf8(a.id, b.id));
}

function change(value: unknown): value is SearchChange {
  return fields(value, "element") && fields(value.element, "named") &&
    fields(value.element.named, "namespace", "key") && value.element.named.namespace === kitId &&
    text(value.element.named.key) && (value.element.named.key === "config" ||
      (value.element.named.key.startsWith("document/") && value.element.named.key.length > "document/".length));
}

export function mutationDiff(value: unknown): value is MutationDiff {
  return fields(value, "v", "baseTx", "tx", "changedInputs", "recomputedDependents") && value.v === 1 &&
    tx(value.baseTx) && tx(value.tx) && BigInt(value.tx) === BigInt(value.baseTx) + 1n &&
    list(value.changedInputs, change) &&
    ordered(value.changedInputs, (a, b) => compareUtf8(a.element.named.key, b.element.named.key)) &&
    Array.isArray(value.recomputedDependents) && value.recomputedDependents.length === 0;
}

const searchFields = ["title", "body", "tags"] as const;

function highlight(value: unknown): value is Highlight {
  return fields(value, "field", "byteStart", "byteEnd", "charStart", "charEnd") &&
    searchFields.some(field => field === value.field) &&
    nat(value.byteStart) && nat(value.byteEnd) && nat(value.charStart) && nat(value.charEnd) &&
    value.byteStart < value.byteEnd && value.charStart < value.charEnd && value.charStart <= value.byteStart &&
    value.charEnd - value.charStart <= value.byteEnd - value.byteStart;
}

function highlightFields(value: unknown, ...keys: string[]): value is Record<string, unknown> & { highlightsOmitted?: number } {
  return fields(value, ...keys) || (fields(value, ...keys, "highlightsOmitted") &&
    nat(value.highlightsOmitted) && value.highlightsOmitted > 0);
}

function hit(value: unknown): value is Hit {
  return highlightFields(value, "id", "score", "highlights") && name(value.id) && nat(value.score) &&
    list(value.highlights, highlight) && value.highlights.length + (value.highlightsOmitted ?? 0) <= 8192 &&
    ordered(value.highlights, (a, b) => searchFields.indexOf(a.field) - searchFields.indexOf(b.field) ||
      (a.byteEnd <= b.byteStart && a.charEnd <= b.charStart ? -1 : 1));
}

const facetKinds = ["string", "keyword", "i64", "bool"] as const;

function compareFacetValues(a: FacetValue, b: FacetValue): number {
  if (a.kind !== b.kind) return facetKinds.indexOf(a.kind) - facetKinds.indexOf(b.kind);
  if (a.kind === "bool" && b.kind === "bool") return Number(a.value) - Number(b.value);
  if (a.kind === "i64" && b.kind === "i64") {
    const left = BigInt(a.value), right = BigInt(b.value);
    return left < right ? -1 : left > right ? 1 : 0;
  }
  return compareUtf8(a.value as string, b.value as string);
}

function bucket(value: unknown): value is FacetBucket {
  return fields(value, "value", "count") && facetValue(value.value) && nat(value.count) && value.count > 0;
}

function facetResult(value: unknown): value is FacetResult {
  return fields(value, "name", "buckets") && name(value.name) && list(value.buckets, bucket) &&
    ordered(value.buckets, (a, b) => compareFacetValues(a.value, b.value));
}

export function queryResult(value: unknown): value is QueryResult {
  if (!highlightFields(value, "tx", "total", "hits", "facets")) return false;
  const { total, hits, facets } = value;
  return tx(value.tx) && nat(total) && list(hits, hit) && hits.length <= Math.min(total, 100) &&
    hits.reduce((count, hit) => count + hit.highlights.length, 0) <= 16_384 &&
    hits.reduce((count, hit) => count + (hit.highlightsOmitted ?? 0), 0) === (value.highlightsOmitted ?? 0) &&
    new Set(hits.map(hit => hit.id)).size === hits.length &&
    ordered(hits, (a, b) => b.score - a.score || compareUtf8(a.id, b.id)) &&
    list(facets, facetResult) && ordered(facets, (a, b) => compareUtf8(a.name, b.name)) &&
    facets.every(({ buckets }) => buckets.reduce((count, bucket) => count + bucket.count, 0) <= total);
}
