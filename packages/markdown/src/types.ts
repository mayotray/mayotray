import type { Ctx, Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type MarkdownOptions = { wasm: WasmSource };
type Scalar = string | number | boolean;
export type MetaValue = Scalar | null | readonly MetaValue[] | Frontmatter;
type MetadataEditValue = Scalar | readonly Scalar[] | { readonly [key: string]: MetadataEditValue };
export type Frontmatter = {
  readonly [key: string]: MetaValue;
} & {
  readonly ""?: readonly (readonly [string, MetaValue])[];
};

export type Section = { depth: number; text: string; slug: string; blockIndex: number };
export type Task = { taskIndex: number; checked: boolean; text: string; sectionSlug?: string };
export type Link = { kind: "external" | "internal" | "image" | "wikilink"; target: string; heading?: string; label: string };
export type CodeBlock = { language: string; content: string };
export type Extract = {
  frontmatter: Frontmatter;
  toc: readonly Section[];
  tasks: readonly Task[];
  links: readonly Link[];
  tags: readonly string[];
  codeBlocks: readonly CodeBlock[];
  plainText: string;
};
export type Inline = { kind: string; text?: string; target?: string; title?: string; heading?: string; safe?: boolean };
export type Cell = { text: string; inlines: readonly Inline[] };
export type Block = {
  kind: string;
  blockIndex: number;
  startByte: number;
  endByte: number;
  startLine: number;
  endLine: number;
  parent?: number;
  depth?: number;
  slug?: string;
  text?: string;
  info?: string;
  language?: string;
  checked?: boolean;
  taskIndex?: number;
  ordered?: boolean;
  tight?: boolean;
  start?: number;
  alignments?: readonly string[];
  rows?: readonly (readonly Cell[])[];
  inlines?: readonly Inline[];
};
export type AST = { source: string; frontmatter: Frontmatter; blocks: readonly Block[] };
export type Snapshot = {
  engine: "mayotray.markdown/1";
  schema: 1;
  tx: Tx;
  markdown: string;
  frontmatter: Frontmatter;
  sections: readonly Section[];
  tasks: readonly Task[];
  links: readonly Link[];
};
export type Edit =
  | { op: "setMarkdown"; source: string }
  | { op: "setFrontmatterKey"; key: string; value: MetadataEditValue }
  | { op: "deleteFrontmatterKey"; key: string }
  | { op: "toggleTask"; taskIndex: number; checked?: boolean }
  | { op: "replaceSection" | "appendToSection"; slug: string; markdown: string }
  | { op: "insertBlock" | "replaceBlock"; blockIndex: number; markdown: string }
  | { op: "deleteBlock"; blockIndex: number };
export type Change = { element: { named: {
  namespace: "mayotray.markdown";
  key: "document" | "frontmatter" | "sections" | "tasks" | "links";
} } };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: readonly Change[];
  recomputedDependents: readonly Change[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type StateInput = { state: Snapshot };
export type MutationInput = StateInput & { baseTx: Tx; ctx: Ctx };
export type ProjectionInput = string | AST | { source: string; state?: never } | { state: Snapshot; source?: never };
