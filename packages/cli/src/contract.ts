import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { parseArgs } from "node:util";
import { canonical, compileBuild, HostError } from "@mayotray/host";
import { N8nError } from "@mayotray/pipeline/n8n";
import { TodoInterchangeError } from "@mayotray/todos/vtodo";

export const context = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
export function contextAt(time: number | undefined, base = context) {
  return time === undefined ? base : { ...base, clockMs: String(time) };
}
export const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const modules = new Map<string, WebAssembly.Module>();
export function wasm(url: URL | undefined) {
  if (!url) throw new Error("The packaged Wasm URL is unavailable");
  const cached = modules.get(url.href);
  if (cached) return cached;
  const module = compileBuild(readFileSync(url));
  if (WebAssembly.Module.imports(module).length) throw new Error("Unexpected Wasm imports");
  modules.set(url.href, module);
  return module;
}

export class Invalid extends Error {}
export function requireInput(valid: unknown, message: string): asserts valid {
  if (!valid) throw new Invalid(message);
}
export function requireDomain(valid: unknown, message: string): asserts valid {
  if (!valid) throw new HostError(message);
}

const verbs = {
  render: "Write a PDF from a layout or native doc, slides, sheet or ledger snapshot --out NEW_FILE",
  inspect: "Summarize a snapshot, XLSX, PPTX, DOCX, CSV, n8n workflow, iCalendar or proof (CSV stdin: --kind csv|sheet.csv)",
  audit: "Check invariants and errors [--partial] [--time UTC]",
  trace: "Explain upstream inputs --target ID|JSON (Sheet: --cell A1)",
  impact: "List downstream effects --target ID|JSON [--set EDIT_JSON] [--query JSON] [--time UTC]",
  preview: "Simulate an edit --set A1=INPUT|EDIT_JSON [--query JSON] [--time UTC]",
  log: "List supplied history and catalogs",
  diff: "Compare pinned states A..B --pins FILE [--doc ID]",
  replay: "Re-execute a slice --pins FILE [--restore]",
  verify: "Check headers, slices, Link cuts and Uses [--pins FILE]",
  lineage: "Trace bindings, Uses and outcomes --target ID",
};
const flags = {
  json: { type: "boolean" }, help: { type: "boolean", short: "h" }, partial: { type: "boolean" },
  kind: { type: "string" }, cell: { type: "string" }, target: { type: "string" }, set: { type: "string" },
  pins: { type: "string" }, at: { type: "string" }, depth: { type: "string" },
  time: { type: "string" }, query: { type: "string" }, doc: { type: "string" }, restore: { type: "boolean" },
  limit: { type: "string" }, skip: { type: "string" }, delimiter: { type: "string" }, out: { type: "string" },
} as const;
export const usage = "mayotray VERB FILE|- [--json] [--kind KIND] [--limit 1..256] [--skip N] [--at REV|CUT|TAG --pins FILE]";
export const help = [
  ...Object.entries(verbs).map(([verb, description]) => ({ verb, description })),
  { verb: "skill", description: "Print the bundled agent skill as Markdown (also: mayotray --skill; no file or options)" },
  { verb: "--version", description: "Print the CLI version (also: mayotray -V; no file or options)" },
];
type Verb = keyof typeof verbs;

function natural(value: string | undefined, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  requireInput(/^(0|[1-9]\d*)$/.test(value) && +value >= min && +value <= max, `Expected integer ${min}..${max}`);
  return +value;
}

export function options(args: string[]) {
  const { values, positionals, tokens } = parseArgs({ args, options: flags, allowPositionals: true, tokens: true });
  const [command, file, range] = positionals;
  if (values.help) return null;
  requireInput(command, usage);
  requireInput(Object.hasOwn(verbs, command) || command === "skill",
    `Unknown command "${command}". Valid commands: ${Object.keys(verbs).join(", ")}, skill`);
  requireInput(command !== "skill" && file && positionals.length === (command === "diff" ? 3 : 2), usage);
  const verb = command as Verb;
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    requireInput(!seen.has(token.name), `Duplicate --${token.name}`);
    seen.add(token.name);
  }
  const target = values.target ?? values.cell;
  requireInput(verb === "render" ? values.out && values.out !== "-" : !seen.has("out"), "Use render with --out NEW_FILE");
  requireInput(!seen.has("cell") || (verb === "trace" && !seen.has("target")), "Use --cell only for Sheet trace");
  requireInput(["trace", "impact", "lineage"].includes(verb) ? target : target === undefined,
    "Use --target with trace, impact or lineage");
  requireInput(verb === "preview" ? values.set : !seen.has("set") || verb === "impact" && values.set,
    "Use --set with preview or supported impact");
  requireInput(!seen.has("depth") || verb === "trace" || verb === "impact", "Use --depth with trace or impact");
  requireInput(!seen.has("restore") || verb === "replay", "Use --restore with replay");
  requireInput(!seen.has("at") || values.at && ["inspect", "audit", "trace", "impact", "preview", "render"].includes(verb),
    "Use --at REV|CUT|TAG with a primitive verb or render");
  requireInput(!seen.has("pins") || values.pins && values.pins !== "-" &&
    (values.at || ["verify", "replay", "diff", "log"].includes(verb)), "Expected --pins FILE with history");
  requireInput(!seen.has("doc") || values.doc && (values.at || verb === "diff"), "Use --doc ID with --at or diff");
  requireInput(!seen.has("query") || values.query && ["trace", "impact", "audit", "preview"].includes(verb),
    "Expected --query JSON with a supported primitive verb");
  let time: number | undefined;
  if (values.time !== undefined) {
    const utc = values.time;
    time = /^-?(0|[1-9]\d*)$/.test(utc) ? Number(utc) : Date.parse(utc);
    requireInput(Number.isSafeInteger(time) && !Object.is(time, -0) && (/^-?(0|[1-9]\d*)$/.test(utc) ||
      (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(utc) &&
      new Date(time).toISOString() === utc.replace(/(:\d\d)Z$/, "$1.000Z"))), "Expected --time UTC milliseconds or ISO timestamp ending in Z");
  }
  return { ...values, verb, file, time, target, range, explicitDepth: seen.has("depth"), limit: natural(values.limit, 50, 1, 256),
    skip: natural(values.skip, 0), depth: natural(values.depth, 16, 0, 256) };
}
export type Options = NonNullable<ReturnType<typeof options>>;

export function read(file: string, codecLimit?: number) {
  const cap = codecLimit ?? 32 * 1024 * 1024;
  const fd = file === "-" ? 0 : openSync(file, "r");
  const chunks: Buffer[] = [];
  try {
    let length = 0;
    while (true) {
      const buffer = Buffer.allocUnsafe(Math.min(65536, cap + 1 - length));
      let used = 0;
      while (used < buffer.length) {
        const n = readSync(fd, buffer, used, buffer.length - used, null);
        if (!n) {
          if (used) chunks.push(buffer.subarray(0, used));
          return Buffer.concat(chunks, length + used);
        }
        used += n;
      }
      length += used;
      if (codecLimit !== undefined) requireDomain(length <= cap, "LimitExceeded");
      else requireInput(length <= cap, "Input exceeds 32 MiB");
      chunks.push(buffer);
    }
  } finally {
    if (file !== "-") closeSync(fd);
  }
}
export function text(bytes: Uint8Array) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Invalid("Expected UTF-8");
  }
}
export function json(input: string, external?: (value: Row) => boolean) {
  try {
    let depth = 0;
    let nodes = 0;
    let fractional = false;
    const keys: Set<string>[] = [];
    const tokens = /"(?:\\.|[^"\\])*"(\s*:)?|[[\]{}]|[-+\d.eE]+|true|false|null/g;
    for (const [token, key] of input.matchAll(tokens)) {
      requireInput(++nodes <= 2_000_000, "Too many JSON tokens");
      if (token === "{" || token === "[") {
        requireInput(++depth <= 32, "JSON is too deep");
        keys.push(new Set());
      } else if (token === "}" || token === "]") {
        depth--;
        keys.pop();
      } else if (key) {
        const name = JSON.parse(token.slice(0, -1));
        requireInput(!keys.at(-1)?.has(name), "Duplicate JSON key");
        keys.at(-1)?.add(name);
      } else if (/^[-\d]/.test(token)) {
        if (!/^-?\d+$/.test(token)) fractional = true;
        requireInput(Math.abs(Number(token)) <= Number.MAX_SAFE_INTEGER, "Expected finite, safe JSON numbers");
      }
    }
    const value: unknown = JSON.parse(input);
    requireInput(value && typeof value === "object" && !Array.isArray(value), "Expected object");
    if (!external?.(value as Row)) {
      requireInput(!fractional, "Expected integer JSON numbers");
      canonical(value);
    }
    return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Invalid) throw error;
    throw new Invalid("Expected a JSON object with safe integers and depth below 32");
  }
}

export type Row = Record<string, unknown>;
export type Report = {
  summary: string; digest: string | null; items?: Row[]; counts?: Record<string, number>;
  losses?: Row[]; severity?: "error" | "warning"; omitted?: number; paged?: boolean; header?: readonly string[];
  diff?: unknown; audit?: Report;
};
export function errorReport(summary: string, details?: Row): Report {
  return { summary, digest: null, severity: "error", ...(details && Object.keys(details).length && { items: [details] }) };
}
export function domainFailure(error: unknown): Report | undefined {
  if (error instanceof N8nError || error instanceof TodoInterchangeError) {
    return errorReport(error.code, { location: error.location, detail: error.detail });
  }
  if (error instanceof HostError) return errorReport(error.code, error.details);
}

export function preview(state: { engine: string }, diff: unknown, check: () => Report, items?: Row[]): Report {
  let audit: Report;
  try {
    audit = check();
  } catch (error) {
    const refusal = domainFailure(error);
    if (!refusal) throw error;
    audit = refusal;
  }
  return { summary: `${state.engine} · preview`, digest: digest(state), diff, audit,
    ...(items && { items, counts: { affected: items.length } }), ...(audit.severity && { severity: audit.severity }) };
}

function pageReport(result: Report, { skip, limit }: { skip: number; limit: number }) {
  const { summary, digest, items = [], counts, losses = [], omitted = 0 } = result;
  const page = result.paged ? items : items.slice(skip, skip + limit);
  const severity = result.severity ?? (losses.length ? "warning" : "info");
  return { ok: severity !== "error", summary, digest, severity, items: page, ...(result.header && { header: result.header }),
    counts: { ...counts, total: items.length + omitted }, omitted: omitted + items.length - page.length, losses };
}
export function envelope(result: Report, paging: { skip: number; limit: number }) {
  return { ...pageReport(result, paging), ...(result.diff !== undefined && { diff: result.diff }),
    ...(result.audit && { audit: pageReport(result.audit, paging) }) };
}

function display(value: unknown): string {
  if (value === undefined) return "";
  if (Array.isArray(value)) {
    if (value[0] === "number" && typeof value[1] === "string" && /^[0-9a-f]{16}$/.test(value[1])) {
      return String(Buffer.from(value[1], "hex").readDoubleBE());
    }
    if (value.length === 2 && ["boolean", "text", "error"].includes(value[0])) return display(value[1]);
    if (value.length === 1 && value[0] === "blank") return "(blank)";
  }
  if (value && typeof value === "object" && "sheetId" in value && "input" in value && "value" in value) {
    const result = display(value.value);
    return value.input && value.input !== result ? `${display(value.input)} → ${result}` : result;
  }
  const s = typeof value === "string" ? value : canonical(value);
  return s.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
export function human(result: ReturnType<typeof envelope>) {
  const lines = [`${result.severity === "info" ? "ok" : result.severity}: ${display(result.summary)}`];
  if (result.digest) lines.push(`sha256 ${result.digest}`);
  if (result.digest || result.items.length) {
    lines.push(Object.entries(result.counts).map(([k, n]) => `${k}=${n}`).join("  "));
  }
  if (result.header?.length) lines.push(`header: ${display(canonical(result.header))}`);
  const keys = [...new Set(result.items.flatMap(row => Object.keys(row)))];
  if (keys.length) {
    const rows = [keys, ...result.items.map(row => keys.map(k =>
      display(result.header && k === "fields" ? canonical(row[k]) : row[k])))];
    const widths = keys.map((_, i) => Math.min(48, Math.max(...rows.map(r => r[i]!.length))));
    for (const row of rows) lines.push(row.map((s, i) => s.padEnd(widths[i]!)).join("  ").trimEnd());
  }
  if (result.omitted) lines.push(`${result.omitted} omitted`);
  for (const loss of result.losses) lines.push(`loss: ${display(loss)}`);
  if (result.diff !== undefined) lines.push(`diff: ${display(result.diff)}`);
  if (result.audit) lines.push(`post-change audit: ${human(result.audit).trimEnd()}`);
  return lines.join("\n");
}
