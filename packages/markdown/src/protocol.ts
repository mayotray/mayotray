import { EngineError, type Tx } from "@mayotray/host";
import type { AST, Extract, MutationDiff, Snapshot } from "./types.js";

export const engineId = "mayotray.markdown/1";
export const kitId = "mayotray.markdown";

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

type Fields = Record<string, unknown>;
const object = (v: unknown): v is Fields => v !== null && typeof v === "object" && !Array.isArray(v);
export function fields(v: unknown, required: string[], optional: string[] = []): v is Fields {
  return object(v) && required.every(k => Object.hasOwn(v, k)) &&
    Object.keys(v).every(k => required.includes(k) || optional.includes(k));
}

export const tx = (v: unknown): v is Tx => typeof v === "string" && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) < 1n << 64n;
const natural = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const text = (v: unknown) => typeof v === "string";
const bool = (v: unknown) => typeof v === "boolean";
const list = (v: unknown, test: (item: unknown) => boolean) => Array.isArray(v) && v.every(test);
const scalar = (v: unknown) => v === null || text(v) || bool(v) || Number.isSafeInteger(v);
function metaValue(v: unknown, depth: number): boolean {
  return scalar(v) || (depth <= 8 && (Array.isArray(v) ? v.every(item => metaValue(item, depth + 1)) : frontmatter(v, depth)));
}
function frontmatter(v: unknown, depth = 1): boolean {
  if (!object(v)) return false;
  return Object.entries(v).every(([key, value]) => key !== "" ? metaValue(value, depth + 1) :
    Array.isArray(value) && value.length > 0 && list(value, entry => Array.isArray(entry) && entry.length === 2 &&
      typeof entry[0] === "string" && /[^\x00-\x7f]/.test(entry[0]) && metaValue(entry[1], depth + 1)));
}

const section = (v: unknown) => fields(v, ["depth", "text", "slug", "blockIndex"]) &&
  natural(v.depth) && v.depth >= 1 && v.depth <= 6 && text(v.text) && text(v.slug) && natural(v.blockIndex);
const task = (v: unknown) => fields(v, ["taskIndex", "checked", "text"], ["sectionSlug"]) &&
  natural(v.taskIndex) && bool(v.checked) && text(v.text) && (!Object.hasOwn(v, "sectionSlug") || text(v.sectionSlug));
const link = (v: unknown) => fields(v, ["kind", "target", "label"], ["heading"]) &&
  (v.kind === "external" || v.kind === "internal" || v.kind === "image" || v.kind === "wikilink") &&
  text(v.target) && text(v.label) && (!Object.hasOwn(v, "heading") || text(v.heading));

export function metadata(v: unknown): v is Pick<Snapshot, "engine" | "schema" | "tx"> {
  return fields(v, ["engine", "schema", "tx"]) && v.engine === engineId && v.schema === 1 && tx(v.tx);
}

export function snapshot(v: unknown): v is Snapshot {
  if (!fields(v, ["engine", "schema", "tx", "markdown", "frontmatter", "sections", "tasks", "links"])) return false;
  const { markdown, frontmatter: meta, sections, tasks, links, ...header } = v;
  return metadata(header) && text(markdown) && !markdown.includes("\r") &&
    frontmatter(meta) && list(sections, section) && list(tasks, task) && list(links, link);
}

const code = (v: unknown) => fields(v, ["language", "content"]) && text(v.language) && text(v.content);
export function extract(v: unknown): v is Extract {
  return fields(v, ["frontmatter", "toc", "tasks", "links", "tags", "codeBlocks", "plainText"]) &&
    frontmatter(v.frontmatter) && list(v.toc, section) && list(v.tasks, task) && list(v.links, link) &&
    list(v.tags, text) && list(v.codeBlocks, code) && text(v.plainText);
}

const inline = (v: unknown) => fields(v, ["kind"], ["text", "target", "title", "heading", "safe"]) &&
  Object.entries(v).every(([k, value]) => k === "safe" ? bool(value) : text(value));
const cell = (v: unknown) => fields(v, ["text", "inlines"]) && text(v.text) && list(v.inlines, inline);
const attributes: Record<string, (value: unknown) => boolean> = {
  parent: natural, depth: natural, slug: text, text, info: text, language: text, checked: bool, taskIndex: natural,
  ordered: bool, tight: bool, start: natural, alignments: v => list(v, text), inlines: v => list(v, inline),
  rows: v => list(v, row => list(row, cell)),
};
const optional = Object.keys(attributes);
function block(v: unknown) {
  return fields(v, ["kind", "blockIndex", "startByte", "endByte", "startLine", "endLine"], optional) &&
    text(v.kind) && natural(v.blockIndex) && natural(v.startByte) && natural(v.endByte) && v.startByte <= v.endByte &&
    natural(v.startLine) && natural(v.endLine) && v.startLine <= v.endLine &&
    optional.every(k => !Object.hasOwn(v, k) || attributes[k]!(v[k]));
}
export function ast(v: unknown): v is AST {
  return fields(v, ["source", "frontmatter", "blocks"]) && text(v.source) && frontmatter(v.frontmatter) && list(v.blocks, block);
}

function changes(v: unknown, allowed: string[]) {
  const seen = new Set<string>();
  return list(v, entry => {
    if (!fields(entry, ["element"]) || !fields(entry.element, ["named"]) ||
        !fields(entry.element.named, ["namespace", "key"])) return false;
    const { namespace, key } = entry.element.named;
    if (namespace !== kitId || !text(key) || !allowed.includes(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
export function diff(v: unknown): v is MutationDiff {
  return fields(v, ["baseTx", "tx", "v", "changedInputs", "recomputedDependents"]) &&
    tx(v.baseTx) && tx(v.tx) && v.v === 1 && changes(v.changedInputs, ["document", "frontmatter"]) &&
    changes(v.recomputedDependents, ["sections", "tasks", "links"]);
}
