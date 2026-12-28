# mayotray.csv

This stateless boundary uses Blood 0.0.25's `csv.Cursor` with strict quotes
and `csv.write_field` with CRLF record terminators. It does not execute
formulas, resolve files or own a journal. Persist the resulting native
`mayotray.table/1` or `mayotray.sheet/1` snapshot, not CSV bytes.

```blood
let options = mayotray.csv.Options { delimiter: ";", header: true }
let page = mayotray.csv.scan("id;note\r\n1;\"a;b\"", options, 0, 10)?
assert page.rows[0][1] == "a;b"
let grid = mayotray.csv.parse("id;note\r\n1;\"a;b\"", options)?
let text = mayotray.csv.emit(grid.rows, ",", false, mut grid.losses)?
```

`scan` validates the whole file using a reusable record buffer. The data
offset excludes the optional header, the page limit is 0–256, and `total`
counts data records. `parse` retains the header in `rows`. A blank record
represents one empty field. Input and output are UTF-8, at most 1 MiB,
10,000 records, 256 columns and 32,767 decoded bytes per field. Materialized
rectangles are limited to 32,768 fields and native snapshots to 2 MiB.

`dispatch` accepts ABI v1 JSON frames. `info` describes the operations.
All conversion requests specify `delimiter` (comma, semicolon or tab) and
`partial` (use `false` unless you accept every reported loss):

- `scan`: `text`, `header`, `offset`, `limit`.
- `importTable` / `importSheet`: `text`, native `ctx`, and `tableName` or
  `sheetName`. Returns `snapshot` and `losses`.
- `exportTable` / `exportSheet`: native `snapshot` and `tableName` or
  `sheetName` (empty selects the first). Returns `text` and `losses`.

Both Table conversions also take `header` and `columns`. An empty array
uses text on import and native kinds on export. Share an explicit column
list to preserve the CSV order and decimal scale. Sheet imports fields as
inert text, not formulas. See the two SDK READMEs for typed mapping and
projection policies.

Partial mode can remove a BOM, pad or truncate ragged rows, neutralize
formula-like fields and project unsupported native features. Inspect
`{code, location, detail}` entries before accepting the result. Bad quotes,
NULs, invalid UTF-8, invalid schema or cell values, invalid native state and
resource violations still refuse. CSV row, column and byte locations are
one-based.
