import { canonical, EngineError } from "@mayotray/host";
import { ics } from "./calendar.js";
import { domainFailure, envelope, errorReport, help, human, Invalid, json, options, read, requireInput, text, usage,
  type Options, type Report } from "./contract.js";
import { csv } from "./csv.js";
import { docx } from "./domains.js";
import { isPdfDocument, pdf } from "./pdf.js";
import { proof, select } from "./proof.js";
import { n8n } from "./pipeline.js";
import { kindOf, primitive, primitiveKinds } from "./registry.js";
import { pptx } from "./slides.js";
import { vtodo } from "./todos.js";
import { coordinates, coordinateKinds } from "./coordinates.js";

const codecKinds = [...coordinateKinds, "brain", "csv", "docx", "ics", "n8n", "pdf", "pptx", "sheet.csv", "slice", "table.csv", "xlsx"];
const kinds = [...new Set([...primitiveKinds, ...codecKinds])].sort().join(", ");

function archiveKind(bytes: Buffer, hint?: string) {
  if (hint === "xlsx" || hint === "pptx" || hint === "docx") return hint;
  const earliest = Math.max(0, bytes.length - 22 - 0xffff);
  for (let end = bytes.length - 22; end >= earliest; end--) {
    if (bytes.readUInt32LE(end) !== 0x06054b50 || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length ||
        bytes.readUInt32LE(end + 4) !== 0) continue;
    const count = bytes.readUInt16LE(end + 10);
    let offset = bytes.readUInt32LE(end + 16);
    if (count !== bytes.readUInt16LE(end + 8) || offset + bytes.readUInt32LE(end + 12) !== end) continue;

    let kind: "pptx" | "docx" | "xlsx" | undefined;
    for (let i = 0; i < count; i++) {
      if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) return "xlsx";
      const name = offset + 46;
      const nameEnd = name + bytes.readUInt16LE(offset + 28);
      const next = nameEnd + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
      if (next > end) return "xlsx";
      const path = bytes.toString("utf8", name, nameEnd);
      if (path === "ppt/presentation.xml") kind ??= "pptx";
      if (path === "word/document.xml") kind ??= "docx";
      if (path === "xl/workbook.xml") kind ??= "xlsx";
      offset = next;
    }
    if (offset === end) return kind ?? "xlsx";
  }
  return "xlsx";
}

async function run(args: Options): Promise<Report> {
  requireInput(args.kind === undefined || primitiveKinds.includes(args.kind) || codecKinds.includes(args.kind),
    `Unknown --kind "${args.kind}". Valid kinds: ${kinds}`);
  if (/\.csv$/i.test(args.file) || args.kind === "csv" || args.kind === "table.csv" || args.kind === "sheet.csv") {
    return csv(args);
  }
  requireInput(args.delimiter === undefined, "--delimiter requires CSV");
  const bytes = read(args.file);
  const zip = bytes.subarray(0, 4).equals(Buffer.from("PK\x03\x04"));
  const decoded = zip ? "" : text(bytes);
  const isIcs = /^BEGIN:VCALENDAR\r?\n/i.test(decoded);
  requireInput(isIcs || !/\.ics$/i.test(args.file), "Expected VCALENDAR");
  const workflow = (value: Record<string, unknown>) => !("engine" in value) && !("schema" in value) &&
    "nodes" in value && "connections" in value;
  const data = zip || isIcs ? {} : json(decoded, workflow);
  const kind = zip ? archiveKind(bytes, args.kind) : isIcs ? "ics" : workflow(data) ? "n8n" : data.schema === "mayotray.slice/1" ? "slice" :
    ["slice", "slices", "commits", "cut", "uses", "outcomes", "catalog"].some(key => key in data) ? "brain" : kindOf(data);
  const history = kind === "brain" || kind === "slice";
  const durable = args.at || history || kind && kind === args.kind;
  if (args.kind && coordinateKinds.includes(args.kind) && !(durable && primitiveKinds.includes(args.kind))) {
    requireInput(!args.partial, "--partial requires CSV, XLSX, PPTX, DOCX, ICS or n8n");
    requireInput(!zip && !isIcs, "Expected JSON");
    return coordinates(data, args);
  }
  if (!kind && ("head" in data || "revision" in data) && data.state && typeof data.state === "object") {
    throw new Invalid("Expected a snapshot, not a host.read() envelope; pass the .state object");
  }
  requireInput(!args.partial || zip || isIcs || kind === "n8n", "--partial requires CSV, XLSX, PPTX, DOCX, ICS or n8n");
  if (args.at) {
    requireInput(history, "--at selects history; use --time for UTC");
    const selected = await select(data, args);
    return args.verb === "render" || args.kind === "pdf" ? pdf(selected.state, args) :
      primitive(selected.state, args, selected.kind);
  }
  if (args.verb === "render" || args.kind === "pdf" || isPdfDocument(data)) return pdf(data, args);
  requireInput(kind && (args.kind === undefined || args.kind === kind), "Unrecognized input or --kind mismatch");
  const historical = ["log", "diff", "replay", "verify", "lineage"].includes(args.verb);
  if (history) {
    requireInput(historical || args.verb === "inspect" || args.verb === "impact", "Select a snapshot with --at");
    requireInput(args.time === undefined && !args.explicitDepth && !args.query && !args.set, "Unexpected primitive options");
    return proof(data, args);
  }
  requireInput(!historical, "Expected a history bundle");
  if (!zip && !isIcs && kind !== "n8n") return primitive(data, args);
  requireInput(args.time === undefined && !args.query && !(args.verb === "impact" && args.set), "Unexpected codec options");
  if (kind === "docx") return docx(bytes, args);
  if (kind === "pptx") return pptx(bytes, args);
  if (kind === "n8n") return n8n(data, args);
  if (zip) return (await import("./sheet.js")).sheet(bytes, args);
  const unfolded = decoded.replace(/\r?\n[ \t]/g, "");
  return /^BEGIN:VTODO\r?$/im.test(unfolded) && !/^BEGIN:VEVENT\r?$/im.test(unfolded)
    ? vtodo(decoded, args) : ics(bytes, args);
}

function failure(error: unknown): Report {
  let summary = "Runtime failure";
  const refusal = domainFailure(error);
  if (refusal) return refusal;
  process.exitCode = 1;
  if (error instanceof Invalid) summary = error.message;
  else if (error instanceof EngineError) return errorReport(error.code, error.details);
  else if (error instanceof Error && "code" in error && typeof error.code === "string") {
    if (error.code.startsWith("ERR_PARSE_ARGS")) summary = `Invalid arguments: ${usage}`;
    else if (error.code === "ENOENT" && "path" in error && typeof error.path === "string") {
      summary = `I/O ENOENT: ${error.path}`;
    } else summary = `I/O ${error.code}`;
  } else if (error instanceof TypeError || error instanceof SyntaxError || error instanceof RangeError) {
    summary = "Invalid input";
  }
  return errorReport(summary);
}

function emit(result: Report, machine: boolean, paging = { skip: 0, limit: 50 }) {
  const report = envelope(result, paging);
  const output = machine ? canonical(report) : human(report);
  requireInput(Buffer.byteLength(output) <= 16 * 1024 * 1024, "Output exceeds 16 MiB; reduce --limit");
  if (!report.ok) process.exitCode ??= 2;
  const stream = machine || report.ok ? process.stdout : process.stderr;
  stream.write(`${output}\n`);
}

export async function runReport(argv: string[]) {
  const machine = argv.includes("--json");
  try {
    const args = options(argv);
    if (args) emit(await run(args), machine, args);
    else emit({ summary: usage, digest: null, items: [...help, { verb: "--kind", description: `Valid kinds: ${kinds}` }] }, machine);
  } catch (error) {
    emit(failure(error), machine);
  }
}
