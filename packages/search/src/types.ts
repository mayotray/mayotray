import type { Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type SearchField = "title" | "body" | "tags";
export type SearchConfig = {
  weights: Record<SearchField, number>;
  stopWords: readonly string[];
};
export type FacetValue =
  | { kind: "string" | "keyword"; value: string }
  | { kind: "i64"; value: string }
  | { kind: "bool"; value: boolean };
export type Facet = { name: string; value: FacetValue };
export type Document = {
  id: string;
  title: string;
  body: string;
  tags: string;
  facets: readonly Facet[];
};
export type Snapshot = {
  engine: "mayotray.search/1";
  schema: 1;
  tx: Tx;
  search_config: SearchConfig;
  search_documents: readonly Document[];
};
export type Edit =
  | { op: "upsert"; document: Document }
  | { op: "delete"; id: string }
  | { op: "configure"; config: SearchConfig };
export type SearchSelectorKey = "config" | `document/${string}`;
export type SearchChange = { element: { named: { namespace: "mayotray.search"; key: SearchSelectorKey } } };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: readonly SearchChange[];
  recomputedDependents: readonly [];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type Filter =
  | { op: "eq"; name: string; value: FacetValue }
  | { op: "in"; name: string; values: readonly FacetValue[] }
  | { op: "range"; name: string; min?: string; max?: string }
  | { op: "and" | "or"; filters: readonly Filter[] }
  | { op: "not"; filter: Filter };
export type Query = {
  text: string;
  mode?: "exact" | "prefix";
  filter?: Filter;
  facets?: readonly string[];
  limit?: number;
  offset?: number;
  maxHighlightsPerDoc?: number;
  maxHighlights?: number;
  highlightOffset?: number;
};
export type Highlight = {
  field: SearchField;
  byteStart: number;
  byteEnd: number;
  charStart: number;
  charEnd: number;
};
export type Hit = { id: string; score: number; highlights: readonly Highlight[]; highlightsOmitted?: number };
export type FacetBucket = { value: FacetValue; count: number };
export type FacetResult = { name: string; buckets: readonly FacetBucket[] };
export type QueryResult = {
  tx: Tx;
  total: number;
  hits: readonly Hit[];
  facets: readonly FacetResult[];
  highlightsOmitted?: number;
};
