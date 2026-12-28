import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createSheetCsvCodec } from "@mayotray/sheet/csv";
import { loadSheetCsvWasm } from "@mayotray/sheet/csv/node";
import { createTableCsvCodec } from "@mayotray/table/csv";
import { loadTableCsvWasm } from "@mayotray/table/csv/node";

export function csv(run, save, check) {
  const input = 'name,note\r\ntext,first\r\nAda,"B, ""C""\r\nD"\r\nZoë,last\r\n';
  const file = save("contacts.csv", Buffer.from(input));
  const digest = createHash("sha256").update(input).digest("hex");
  const counts = { rows: 3, columns: 2, losses: 0 };
  const page = ["--skip", "1", "--limit", "1"];
  const expected = { digest, summary: "table · CSV inspect", counts: { ...counts, total: 3 },
    header: ["name", "note"], items: [{ row: 2, fields: ["Ada", 'B, "C"\r\nD'] }], omitted: 2 };
  check(["inspect", file, ...page], "", 0, expected);
  check(["inspect", "-", "--kind", "csv", ...page], input, 0, expected);
  check(["audit", "-", "--kind", "table.csv"], input, 0, {
    digest, summary: "table · CSV audit", counts: { ...counts, total: 0 },
  });
  check(["inspect", file, "--limit", "1"], "", 0,
    `ok: table · CSV inspect\nsha256 ${digest}\nrows=3  columns=2  losses=0  total=3\n` +
    'header: ["name","note"]\nrow  fields\n1    ["text","first"]\n2 omitted\n', true);
  const sheet = run(["inspect", file, "--kind", "sheet.csv", ...page], "");
  assert.equal(sheet.digest, digest);
  assert.equal(sheet.counts.total, 4);
  assert.deepEqual(sheet.items, [{ row: 2, fields: ["text", "first"] }]);
  assert.deepEqual(sheet.header, []);
  for (const [kind, codec] of [
    ["table.csv", createTableCsvCodec({ wasm: loadTableCsvWasm() })],
    ["sheet.csv", createSheetCsvCodec({ wasm: loadSheetCsvWasm() })],
  ]) {
    const flags = ["-", "--kind", kind];
    const ragged = "x,y\r\na,b\r\nc\r\nd,e,f\r\n";
    const { losses } = codec.scan(ragged, { partial: true });
    assert.equal(losses.length, 2);
    for (const verb of ["inspect", "audit"]) {
      const args = [verb, ...flags, "--limit", "1"];
      const strict = run(args, ragged, 2);
      assert.equal(strict.summary, "RaggedRow");
      assert.ok(strict.items[0].location && strict.items[0].detail);
      const report = run([...args, "--partial"], ragged);
      assert.equal(report.severity, "warning");
      assert.deepEqual(report.losses, losses);
      assert.equal(report.items.length, verb === "audit" ? 0 : 1);
      const malformed = run([...args, "--partial", "--skip", "15"], 'x,y\r\na,b\r\n"open', 2);
      assert.equal(malformed.summary, "MalformedCsv");
      assert.ok(malformed.items[0].location);
    }
    const bom = "\ufeffx;y\r\n1;2\r\n";
    const delimited = ["audit", ...flags, "--delimiter", ";"];
    run(delimited, bom, 2);
    const partial = run([...delimited, "--partial"], bom);
    assert.equal(partial.counts.columns, 2);
    assert.equal(partial.losses.length, 1);
    assert.deepEqual(partial.losses, codec.scan(bom, { partial: true, delimiter: ";" }).losses);
    run(["inspect", ...flags, "--partial"], Buffer.from([255]), 2);
  }
  for (const header of ["x,x", "x,"]) {
    const bad = run(["inspect", "-", "--kind", "csv", "--partial"], `${header}\r\n1,2`, 2);
    assert.equal(bad.summary, "InvalidHeader");
  }
  const header = Array.from({ length: 64 }, (_, i) => `col${i}`).join("\t");
  const data = Array(64).fill("v").join("\t");
  const large = run(["inspect", "-", "--kind", "csv", "--delimiter", "tab", "--skip", "599", "--limit", "1"],
    `${header}\r\n${`${data}\r\n`.repeat(600)}`);
  assert.equal(large.counts.total, 600);
  assert.equal(large.omitted, 599);
  assert.deepEqual(large.items, [{ row: 600, fields: data.split("\t") }]);
  const largeFile = save("large.csv", Buffer.alloc(1024 * 1024 + 1));
  check(["audit", largeFile, "--partial"], "", 2, { summary: "LimitExceeded" });
  run(["inspect", file, "--kind", "xlsx"], "", 1);
  run(["inspect", file, "--delimiter", "|"], "", 1);
  run(["inspect", "-", "--delimiter", ";"], "{}", 1);
  run(["audit", file, "--query", "{}"], "", 1);
  run(["inspect", file, "--at", "1"], "", 1);
  run(["trace", file, "--target", "name"], "", 1);
}
