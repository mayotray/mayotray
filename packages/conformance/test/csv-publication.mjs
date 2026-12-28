import { createSheetCsvCodec } from "@mayotray/sheet/csv";
import { createTableCsvCodec } from "@mayotray/table/csv";

export function publish(tableBytes, sheetBytes, files) {
  const table = createTableCsvCodec({ wasm: tableBytes });
  const sheet = createSheetCsvCodec({ wasm: sheetBytes });
  const decoder = new TextDecoder();
  const columns = [{ name: "id", kind: "int64" }, { name: "amount", kind: "decimal", scale: 2 }];
  const balances = table.import("id,amount\r\n9007199254740993,-92233720368547758.08\r\n", { columns });
  const text = decoder.decode(table.export(balances.snapshot, { columns }).bytes);
  const { snapshot, losses } = sheet.import("\uFEFFname,note\r\nAda,=1+2\r\nBob", { partial: true });
  const safe = sheet.export(snapshot, { partial: true });
  return JSON.stringify({
    balances, text, losses, safe: decoder.decode(safe.bytes), corrections: safe.losses,
    oracle: files.map(({ delimiter, source }) => {
      const { rows } = table.scan(source, { delimiter, header: false, limit: 256 });
      const book = sheet.import(source, { delimiter });
      const emitted = decoder.decode(sheet.export(book.snapshot, { delimiter }).bytes);
      return { rows, emitted };
    }),
  });
}
