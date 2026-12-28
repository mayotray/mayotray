import { createHash } from "node:crypto";
import { CsvRefusal } from "@mayotray/host/csv";
import { createTableCsvCodec } from "@mayotray/table/csv";
import { loadTableCsvWasm } from "@mayotray/table/csv/node";
import { read, requireInput, type Options, type Report } from "./contract.js";

async function sheetCodec() {
  const { createSheetCsvCodec } = await import("@mayotray/sheet/csv");
  const { loadSheetCsvWasm } = await import("@mayotray/sheet/csv/node");
  return createSheetCsvCodec({ wasm: loadSheetCsvWasm() });
}

export async function csv(args: Options): Promise<Report> {
  requireInput(args.verb === "inspect" || args.verb === "audit", "CSV supports inspect and audit only");
  requireInput(!args.at && !args.query && args.time === undefined, "Unexpected CSV options");
  requireInput(args.kind === undefined || ["csv", "table.csv", "sheet.csv"].includes(args.kind), "Unrecognized input or --kind mismatch");
  const delimiter = args.delimiter === "tab" ? "\t" : args.delimiter ?? ",";
  requireInput(delimiter === "," || delimiter === ";" || delimiter === "\t", "Expected --delimiter ',', ';' or tab");
  const bytes = read(args.file, 1024 * 1024);
  const sheet = args.kind === "sheet.csv";
  const codec = sheet ? await sheetCodec() : createTableCsvCodec({ wasm: loadTableCsvWasm() });
  const inspect = args.verb === "inspect";
  try {
    const { header, rows, total, width, losses } = codec.scan(bytes, {
      delimiter, partial: !!args.partial, offset: inspect ? Math.min(args.skip, 10_000) : 0, limit: inspect ? args.limit : 0,
    });
    return {
      summary: `${sheet ? "sheet" : "table"} · CSV ${args.verb}`,
      digest: createHash("sha256").update(bytes).digest("hex"),
      counts: { rows: total, columns: width, losses: losses.length },
      losses: [...losses],
      ...(inspect && {
        header, paged: true, omitted: total - rows.length,
        items: rows.map((fields, index) => ({ row: args.skip + index + 1, fields })),
      }),
    };
  } catch (error) {
    if (!(error instanceof CsvRefusal)) throw error;
    return { summary: error.code, digest: null, severity: "error", paged: true,
      items: [{ location: error.location, detail: error.detail }] };
  }
}
