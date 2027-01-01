# mayotray.csv

This stateless boundary uses Blood 0.0.29's `csv.Cursor` with strict quotes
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
rectangles in `parse` and `emit` are limited to 32,768 fields. Table
conversions allow 64,000 fields including the header. Native Table snapshots
are limited to 2 MiB and Sheet snapshots to 4 MiB.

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

`importTable` also accepts `normalizeHeaders: true` with `header: true`.
It returns `headerMapping` entries `{column, original, normalized, collision}`
in one-based source order, separate from `losses`. Names use lowercase
ASCII alphanumeric runs joined by underscores, `column_N` when empty
and `_2`, `_3`, … for collisions, bounded to 64 bytes. Match explicit
`columns` against these normalized names. Without this flag an invalid
identifier returns `InvalidHeader` with its value and `/rows/1/N`.

To append, convert each record-aligned chunk independently and apply native
`mayotray.table` `appendRows` edits together. Each edit carries `table`,
`columns` (canonical `{name, kind}` pairs) and nonempty `rows` of
`{cells, id}`. Pass `id: null` to continue generated identities in the
destination, or use distinct explicit IDs. Compare header mappings and
review losses before applying; chunking does not bypass the snapshot cap.

Partial mode can remove a BOM, pad or truncate ragged rows, neutralize
formula-like fields and project unsupported native features. Inspect
`{code, location, detail}` entries before accepting the result. Bad quotes,
NULs, invalid UTF-8, invalid schema or cell values, invalid native state and
resource violations still refuse. CSV row, column and byte locations are
one-based.
