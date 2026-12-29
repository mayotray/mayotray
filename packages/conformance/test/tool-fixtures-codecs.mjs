import { createHash } from "node:crypto";
import { externalXlsx, storedZip } from "../../../scripts/ooxml-fixture.ts";
import { calendarEvent, createCalendar, localDateTime } from "@mayotray/calendar";
import { exportIcs, importIcs } from "@mayotray/calendar/ics";
import { loadCalendarWasm } from "@mayotray/calendar/node";
import { createDoc } from "@mayotray/doc";
import { loadDocWasm } from "@mayotray/doc/node";
import { createDocxCodec } from "@mayotray/doc/docx";
import { loadDocxWasm } from "@mayotray/doc/docx/node";
import { canonical } from "@mayotray/host";
import { createSheetKit } from "@mayotray/sheet";
import { createSheetCsvCodec } from "@mayotray/sheet/csv";
import { loadSheetCsvWasm } from "@mayotray/sheet/csv/node";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createXlsxCodec } from "@mayotray/sheet/xlsx";
import { loadXlsxWasm } from "@mayotray/sheet/xlsx/node";
import { createTableCsvCodec } from "@mayotray/table/csv";
import { loadTableCsvWasm } from "@mayotray/table/csv/node";

export const sheetCtx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
export const calendarCtx = { ...sheetCtx, tzVersion: "2026f" };
export const window = { startMs: "1735689600000", endMs: "1735948800000" };
const page = { limit: 10, skip: 0 };
const ref = (kind, content) => `${kind}:sha256:${createHash("sha256").update(content).digest("hex")}`;
const outputPage = (losses, { limit, skip }) => {
  const rows = losses.slice(skip, skip + limit);
  return { losses: rows, total: losses.length, omitted: losses.length - rows.length };
};

let cached;
export function codecSetup() {
  if (cached) return cached;
  const sheet = createSheetKit(loadSheetWasm("tier0_calc"));
  const sheetState = sheet.apply({
    ...sheet.init({ ctx: sheetCtx, names: [] }), baseTx: "0", ctx: sheetCtx,
    edits: [{ op: "set", sheetId: 1, row: 1, col: 1, input: "=2+3" }],
  }).state;
  const codec = createXlsxCodec(new WebAssembly.Module(loadXlsxWasm()));
  const calendar = createCalendar(loadCalendarWasm());
  const calendarState = calendar.apply({
    ...calendar.init({ ctx: calendarCtx }), baseTx: "0", ctx: calendarCtx, edits: [
      { op: "createCalendar", calendar: { id: "work", name: "Work" } },
      { op: "upsertEvent", event: calendarEvent({
        id: "standup", calendarId: "work", start: localDateTime({ year: 2025, month: 1, day: 1 }, 9),
        durationMs: "900000", rrule: "FREQ=DAILY;COUNT=2",
      }) },
    ],
  }).state;
  return cached = { codec, sheetState, calendar, calendarState };
}

export { externalXlsx };

export function docxSetup() {
  const sdk = createDoc({ wasm: loadDocWasm() });
  const codec = createDocxCodec({ wasm: loadDocxWasm() });
  const part = { kind: "slot", slot: { slotKey: "total", expected: "i64" } };
  const slot = {
    slotKey: "total", sourceDoc: "sales", sourceRev: { tx: "1", engine: "mayotray.sheet/1", digest: "a".repeat(64) },
    value: { kind: "i64Decimal", value: "9007199254740993" },
  };
  const paragraph = { id: "amount", kind: "paragraph", rows: [[{ kind: "literal", text: "Total: " }, part]] };
  const logo = { id: "logo", kind: "asset_ref", rows: [[{ kind: "literal", text: "brand:logo" }]] };
  const document = blocks => sdk.apply({
    ...sdk.init({ ctx: sheetCtx }), ctx: sheetCtx, baseTx: "0", edits: [
      { op: "setTemplate", root: { kind: "document", title: "Close" },
        nodes: [{ id: "report", kind: "section", title: "Sales", blocks }] },
      { op: "bind", slot },
    ],
  }).state;
  return { sdk, codec, state: document([paragraph]), withLogo: document([paragraph, logo]) };
}

export function externalDocx({ snapshot, comments = false } = {}) {
  const main = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const pkg = "http://schemas.openxmlformats.org/package/2006/relationships";
  const mime = "application/vnd.openxmlformats-officedocument.wordprocessingml";
  return storedZip({
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Override PartName="/word/document.xml" ContentType="${mime}.document.main+xml"/>
      ${comments ? `<Override PartName="/word/comments.xml" ContentType="${mime}.comments+xml"/>` : ""}
      ${snapshot ? '<Override PartName="/word/mayotray.json" ContentType="application/json"/>' : ""}
    </Types>`,
    "_rels/.rels": `<Relationships xmlns="${pkg}"><Relationship Type="${rel}/officeDocument" Id="doc" Target="word/document.xml"/></Relationships>`,
    "word/document.xml": `<w:document xmlns:w="${main}"><w:body><w:p><w:r><w:t>Edited in Word</w:t></w:r>
      ${comments ? '<w:r><w:commentReference w:id="0"/></w:r>' : ""}
    </w:p></w:body></w:document>`,
    ...(comments && {
      "word/_rels/document.xml.rels": `<Relationships xmlns="${pkg}"><Relationship Type="${rel}/comments" Id="comments" Target="comments.xml"/></Relationships>`,
      "word/comments.xml": `<w:comments xmlns:w="${main}"><w:comment w:author="Editor" w:id="0"><w:p><w:r><w:t>Review</w:t></w:r></w:p></w:comment></w:comments>`,
    }),
    ...(snapshot && { "word/mayotray.json": canonical(snapshot) }),
  });
}

function csvFixtures(domain, load, options) {
  const prefix = `mayotray.${domain}.csv`;
  const clean = Buffer.from("id;amount\r\n9007199254740993;4.20\r\n");
  const ragged = Buffer.from("x,y\r\na,b\r\nc\r\nd,e,f\r\n");
  const second = { limit: 1, skip: 1 };
  return {
    [`${prefix}.importCsv`]: () => {
      const codec = load();
      return [
        [clean, { ctx: sheetCtx, delimiter: ";", ...options }, page],
        [ragged, { partial: true }, second],
      ].map(([bytes, request, bounds]) => {
        const { snapshot, losses } = codec.import(bytes, request);
        return {
          input: { bytesRef: ref("csv", bytes), ...request, ...bounds },
          output: { snapshotRef: ref("snapshot", canonical(snapshot)), ...outputPage(losses, bounds) },
        };
      });
    },
    [`${prefix}.exportCsv`]: () => {
      const codec = load();
      const normal = codec.import(clean, { delimiter: ";", ...options }).snapshot;
      const lossy = domain === "sheet" ? codecSetup().sheetState : codec.import("note\r\n=2+3\r\n").snapshot;
      return [[normal, { delimiter: "\t", ...options }], [lossy, { partial: true }]].map(([snapshot, request]) => {
        const { bytes, losses } = codec.export(snapshot, request);
        return {
          input: { source: { kind: "snapshot", snapshot }, ...request, ...page },
          output: { bytesRef: ref("csv", bytes), ...outputPage(losses, page) },
        };
      });
    },
    [`${prefix}.scanCsv`]: () => {
      const codec = load();
      return [[clean, { delimiter: ";" }, page], [ragged, { partial: true, header: true }, second]]
        .map(([bytes, request, bounds]) => {
          const { header, rows, total, width, losses } = codec.scan(bytes,
            { ...request, offset: bounds.skip, limit: bounds.limit });
          const lossPage = outputPage(losses, bounds);
          return {
            input: { bytesRef: ref("csv", bytes), ...request, ...bounds },
            output: { header, rows, width, total, omitted: total - rows.length,
              losses: lossPage.losses, lossesTotal: lossPage.total, lossesOmitted: lossPage.omitted },
          };
        });
    },
  };
}

export const fixtures = {
  ...csvFixtures("table", () => createTableCsvCodec({ wasm: loadTableCsvWasm() }), {
    tableName: "Balances", header: true,
    columns: [{ name: "id", kind: "int64" }, { name: "amount", kind: "decimal", scale: 2 }],
  }),
  ...csvFixtures("sheet", () => createSheetCsvCodec({ wasm: loadSheetCsvWasm() }), { sheetName: "Balances" }),
  "mayotray.doc.docx.importDocx": () => {
    const { codec, state } = docxSetup();
    return [[codec.export(state).bytes, {}], [externalDocx({ comments: true }), { partial: true }]].map(([bytes, options]) => {
      const { snapshot, losses } = codec.import(bytes, options);
      return {
        input: { bytesRef: ref("docx", bytes), ...options, ...page },
        output: { snapshotRef: ref("snapshot", canonical(snapshot)), ...outputPage(losses, page) },
      };
    });
  },
  "mayotray.doc.docx.exportDocx": () => {
    const { codec, state, withLogo } = docxSetup();
    return [[state, {}], [withLogo, { partial: true }]].map(([snapshot, options]) => {
      const { bytes, losses } = codec.export(snapshot, options);
      return {
        input: { source: { kind: "snapshot", snapshot }, ...options, ...page },
        output: { bytesRef: ref("docx", bytes), ...outputPage(losses, page) },
      };
    });
  },
  "mayotray.sheet.xlsx.importXlsx": async () => {
    const { codec, sheetState } = codecSetup();
    const clean = Buffer.from(codec.export(sheetState));
    return [
      [clean, {}, page],
      [externalXlsx(), { partial: true }, { limit: 1, skip: 1 }],
    ].map(([bytes, options, bounds]) => {
      const { snapshot, losses } = codec.import({ bytes, ctx: sheetCtx, ...options });
      return {
        input: { bytesRef: ref("xlsx", bytes), ctx: sheetCtx, ...options, ...bounds },
        output: { snapshotRef: ref("snapshot", canonical(snapshot)), ...outputPage(losses, bounds) },
      };
    });
  },
  "mayotray.sheet.xlsx.exportXlsx": async () => {
    const { codec, sheetState } = codecSetup();
    const { bytes, losses } = codec.export(sheetState, {});
    return [{
      input: { source: { kind: "snapshot", snapshot: sheetState }, ...page },
      output: { bytesRef: ref("xlsx", Buffer.from(bytes)), ...outputPage(losses, page) },
    }];
  },
  "mayotray.calendar.ics.importIcs": () => {
    const { calendar, calendarState } = codecSetup();
    const clean = exportIcs(calendar, { state: calendarState }).bytes;
    const extended = Buffer.from(new TextDecoder().decode(clean).replace("END:VEVENT", "X-TEST:unsupported\r\nEND:VEVENT"));
    return [[clean, {}], [extended, { partial: true }]].map(([bytes, options]) => {
      const { snapshot, losses } = importIcs(calendar, { bytes, ctx: calendarCtx, ...options });
      return {
        input: { bytesRef: ref("ics", bytes), ctx: calendarCtx, ...options, ...page },
        output: { snapshotRef: ref("snapshot", canonical(snapshot)), ...outputPage(losses, page) },
      };
    });
  },
  "mayotray.calendar.ics.exportIcs": async () => {
    const { calendar, calendarState } = codecSetup();
    return [{}, { window, partial: true }].map(options => {
      const { bytes, losses } = exportIcs(calendar, { state: calendarState, ...options });
      return {
        input: { source: { kind: "snapshot", snapshot: calendarState }, ...options, ...page },
        output: { bytesRef: ref("ics", bytes), ...outputPage(losses, page) },
      };
    });
  },
};
