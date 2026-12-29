import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { canonical } from "@mayotray/host";
import type { Cell, QueryResult, Table } from "@mayotray/sql";
import { loadSql } from "@mayotray/sql/node";
import { afterAll, expect, it } from "vitest";

const db = new DatabaseSync(":memory:");
afterAll(() => db.close());

function cell(value: SQLOutputValue, decimal = false): Cell {
  if (value === null) return { kind: "blank" };
  if (typeof value === "bigint") return { kind: "i64Decimal", value: String(value) };
  if (typeof value === "string") return { kind: decimal ? "decimal" : "text", value };
  if (typeof value === "number") {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value);
    return { kind: "floatBits", value: bytes.toString("hex") };
  }
  throw new Error("Unexpected SQLite value");
}

type Input = bigint | string | null;

function table(name: string, schema: Record<string, "i64" | "text" | "decimal">, data: Input[][]): Table {
  const columns = Object.entries(schema).map(([name, type]) => ({ name, type }));
  const affinity = { i64: "INTEGER", text: "TEXT", decimal: "REAL" };
  db.exec(`CREATE TABLE "${name}" (${columns.map(c => `"${c.name}" ${affinity[c.type]}`).join(", ")})`);
  const insert = db.prepare(`INSERT INTO "${name}" VALUES (${columns.map(() => "?").join(", ")})`);
  const rows = data.map((values, i) => {
    insert.run(...values);
    return {
      id: `r${String(i).padStart(5, "0")}`,
      values: values.map((value, j) => cell(value, columns[j]!.type === "decimal")),
    };
  });
  return { name, columns, rows };
}

const regions = ["north", "south", "east", "west"];
const statuses = ["paid", "pending", "refunded", null];
const orders = table("orders", {
  id: "i64", customer_id: "i64", region: "text", status: "text", amount: "i64", created_day: "i64",
}, Array.from({ length: 120 }, (_, i) => [
  BigInt(i + 1), BigInt(i % 12 + 1), regions[i % 4]!, statuses[i % 4] ?? null,
  BigInt(100 + (i * 37) % 900), BigInt(20250101 + i % 28),
]));
const customers = table("customers", { id: "i64", name: "text", segment: "text", country: "text" },
  Array.from({ length: 12 }, (_, i) => [
    BigInt(i + 1), `Customer ${i + 1}`, ["smb", "enterprise", "consumer"][i % 3]!, ["US", "DE", "JP", "BR"][i % 4]!,
  ]));
const products = table("products", { id: "i64", sku: "text", category: "text", price: "decimal" },
  Array.from({ length: 10 }, (_, i) => [
    BigInt(i + 1), `SKU-${1000 + i}`, ["hardware", "software", "services"][i % 3]!, "19.99",
  ]));

const client = loadSql();
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const empty = client.init({ ctx }).state;
const { state } = client.apply({
  state: empty, baseTx: empty.tx, ctx,
  edits: [orders, customers, products].map(table => ({ op: "putTable", table })),
});

type Case = {
  sql: string;
  sqlite?: string;
  params?: Input[];
  tied?: boolean;
  decimalColumn?: string;
};

function compare({ sql, sqlite = sql, params, tied, decimalColumn }: Case) {
  const statement = db.prepare(sqlite);
  statement.setReadBigInts(true);
  statement.setReturnArrays(true);
  const columns = statement.columns().map(column => column.name);
  const rows = statement.all(...(params ?? [])).map(row =>
    columns.map((column, i) => cell(row[i]!, column === decimalColumn)));
  const input = params ? { state, sql, params: params.map(value => cell(value)) } : { state, sql };
  const actual = client.query(input);
  if (tied) expect(new Set(rows.map(row => canonical(row[1]))).size).toBe(1);
  const comparable = (rows: QueryResult["rows"]) => tied ? rows.map(row => canonical(row)).sort() : rows;
  expect({ ...actual, rows: comparable(actual.rows) }).toStrictEqual({ tx: state.tx, columns, rows: comparable(rows) });
}

const isoDay = "substr(created_day, 1, 4) || '-' || substr(created_day, 5, 2) || '-' || substr(created_day, 7, 2)";

const supported: Case[] = [
  { sql: "SELECT region, COUNT(*) AS orders, SUM(amount) AS revenue, AVG(amount) AS avg_order FROM orders GROUP BY region ORDER BY revenue DESC" },
  { sql: "SELECT status, COUNT(*) AS n, SUM(amount) AS total FROM orders GROUP BY status ORDER BY total DESC" },
  { sql: "SELECT c.segment, COUNT(*) AS orders, SUM(o.amount) AS revenue FROM orders AS o INNER JOIN customers AS c ON o.customer_id = c.id GROUP BY c.segment ORDER BY revenue DESC" },
  { sql: "SELECT c.name, COUNT(o.id) AS n FROM customers AS c LEFT JOIN orders AS o ON o.customer_id = c.id GROUP BY c.name ORDER BY n DESC, c.name" },
  { sql: "SELECT o.region, p.category, SUM(o.amount) AS revenue FROM orders AS o INNER JOIN customers AS c ON o.customer_id = c.id INNER JOIN products AS p ON p.id = o.customer_id GROUP BY o.region, p.category ORDER BY revenue DESC" },
  { sql: "SELECT COALESCE(status, 'unknown') AS status_label, COUNT(*) AS n FROM orders GROUP BY COALESCE(status, 'unknown') ORDER BY n DESC", tied: true },
  { sql: "SELECT region, SUM(amount) / NULLIF(COUNT(*), 0) AS avg_amount FROM orders GROUP BY region ORDER BY avg_amount DESC" },
  { sql: "SELECT CASE WHEN amount >= 700 THEN 'high' WHEN amount >= 400 THEN 'mid' ELSE 'low' END AS bucket, COUNT(*) AS n FROM orders GROUP BY CASE WHEN amount >= 700 THEN 'high' WHEN amount >= 400 THEN 'mid' ELSE 'low' END ORDER BY n DESC" },
  { sql: "SELECT COUNT(DISTINCT customer_id) AS unique_customers FROM orders" },
  { sql: "SELECT region, COUNT(DISTINCT customer_id) AS u FROM orders GROUP BY region ORDER BY u DESC LIMIT 10", tied: true },
  { sql: "SELECT region, COUNT(*) AS c FROM orders GROUP BY region HAVING COUNT(*) >= 10 ORDER BY c DESC LIMIT 10", tied: true },
  { sql: "SELECT region, id, ROW_NUMBER() OVER (PARTITION BY region ORDER BY amount DESC, id ASC) AS rn FROM orders ORDER BY region, rn LIMIT 20" },
  { sql: "SELECT id, customer_id, amount, LAG(amount) OVER (PARTITION BY customer_id ORDER BY id) AS prev_amount FROM orders ORDER BY id LIMIT 20" },
  { sql: "SELECT region, id, SUM(amount) OVER (PARTITION BY region) AS region_total FROM orders ORDER BY region, id LIMIT 20" },
  { sql: "WITH totals AS (SELECT region, SUM(amount) AS revenue FROM orders GROUP BY region), ranked AS (SELECT region, revenue FROM totals) SELECT region, revenue FROM ranked ORDER BY revenue DESC" },
  { sql: "SELECT region AS label, SUM(amount) AS v FROM orders GROUP BY region UNION ALL SELECT 'all', SUM(amount) FROM orders ORDER BY label" },
  { sql: "SELECT DISTINCT region FROM orders ORDER BY region" },
  { sql: "SELECT region || '-' || COALESCE(status, 'none') AS key, COUNT(*) AS n FROM orders GROUP BY region || '-' || COALESCE(status, 'none') ORDER BY n DESC LIMIT 5", tied: true },
  {
    sql: "SELECT id, amount * DECIMAL '0.0825' AS tax FROM orders ORDER BY id LIMIT 5",
    sqlite: "SELECT id, printf('%d.%04d', amount * 825 / 10000, amount * 825 % 10000) AS tax FROM orders ORDER BY id LIMIT 5",
    decimalColumn: "tax",
  },
  { sql: "WITH t(a, b) AS (SELECT region, SUM(amount) FROM orders GROUP BY region) SELECT a, b FROM t ORDER BY b DESC" },
  { sql: "SELECT a.id AS a_id, b.id AS b_id FROM products AS a INNER JOIN products AS b ON a.id < b.id ORDER BY a_id, b_id LIMIT 10" },
  { sql: "SELECT region, SUM(amount) AS revenue FROM orders GROUP BY region HAVING revenue > 0 ORDER BY revenue DESC" },
  { sql: "SELECT COUNT(*) AS n FROM orders WHERE amount > 500" },
  { sql: "SELECT MIN(region) AS lo, MAX(region) AS hi FROM orders" },
  { sql: "SELECT status, COUNT(*) AS c FROM orders WHERE status IS NOT NULL GROUP BY status ORDER BY c DESC", tied: true },
  { sql: "SELECT COUNT(*) AS n FROM customers WHERE name LIKE '%Customer 1%'" },
  {
    sql: "SELECT COUNT(*) AS n FROM customers WHERE name ILIKE '%customer%'",
    sqlite: "SELECT COUNT(*) AS n FROM customers WHERE name LIKE '%customer%'",
  },
  { sql: "SELECT COUNT(*) AS n FROM orders WHERE status IN ('paid', 'pending')" },
  { sql: "SELECT COUNT(*) AS n FROM orders WHERE created_day BETWEEN 20250105 AND 20250115" },
  { sql: "SELECT CAST(amount AS TEXT) AS a FROM orders LIMIT 1" },
  { sql: "SELECT LOWER(region) AS r, COUNT(*) AS n FROM orders GROUP BY LOWER(region)" },
  { sql: "SELECT SUBSTR(sku, 1, 3) AS prefix, COUNT(*) AS n FROM products GROUP BY SUBSTR(sku, 1, 3)" },
  { sql: "SELECT TRIM(name) AS n FROM customers LIMIT 1" },
  { sql: "SELECT COUNT(*) AS n FROM orders WHERE customer_id IN (SELECT id FROM customers WHERE segment = 'smb')" },
  { sql: "SELECT COUNT(*) AS n FROM customers AS c WHERE EXISTS (SELECT 1 FROM orders AS o WHERE o.customer_id = c.id)" },
  { sql: "SELECT c.name FROM customers AS c WHERE NOT EXISTS (SELECT 1 FROM orders AS o WHERE o.customer_id = c.id)" },
  { sql: "SELECT region, SUM(amount) AS revenue FROM orders GROUP BY region HAVING SUM(amount) > (SELECT AVG(amount) FROM orders)" },
  { sql: "SELECT region, revenue FROM (SELECT region, SUM(amount) AS revenue FROM orders GROUP BY region) AS t ORDER BY revenue DESC" },
  { sql: "SELECT COUNT(*) AS n FROM (WITH t AS (SELECT id FROM orders) SELECT id FROM t)" },
  {
    sql: "SELECT DATE_TRUNC('month', created_day) AS m, COUNT(*) AS n FROM orders GROUP BY DATE_TRUNC('month', created_day)",
    sqlite: `SELECT date(${isoDay}, 'start of month') AS m, COUNT(*) AS n FROM orders GROUP BY m`,
  },
  {
    sql: "SELECT STRFTIME('%Y', created_day) AS y FROM orders LIMIT 1",
    sqlite: `SELECT strftime('%Y', ${isoDay}) AS y FROM orders LIMIT 1`,
  },
  {
    sql: "SELECT COUNT(*) AS n FROM orders WHERE created_day < DATE '2025-01-15'",
    sqlite: "SELECT COUNT(*) AS n FROM orders WHERE created_day < date('2025-01-15')",
  },
  {
    sql: "SELECT EXTRACT(minute FROM created_day) AS m FROM orders LIMIT 1",
    sqlite: `SELECT CAST(strftime('%M', ${isoDay}) AS INTEGER) AS m FROM orders LIMIT 1`,
  },
  { sql: "SELECT c.id, o.id FROM orders AS o RIGHT JOIN customers AS c ON o.customer_id = c.id ORDER BY c.id LIMIT 5" },
  { sql: "SELECT o.id, c.id FROM orders AS o FULL OUTER JOIN customers AS c ON o.customer_id = c.id ORDER BY o.id LIMIT 5" },
  { sql: "SELECT CASE status WHEN 'paid' THEN 1 ELSE 0 END AS is_paid FROM orders LIMIT 3" },
  { sql: "SELECT ROW_NUMBER() OVER (ORDER BY id) AS rn FROM orders LIMIT 1" },
  { sql: "SELECT COALESCE(SUM(amount) / NULLIF(COUNT(*), 0), 0) AS avg FROM orders" },
  { sql: "SELECT region, (SELECT COUNT(*) FROM customers) AS c FROM orders LIMIT 1" },
  { sql: "SELECT id FROM orders LIMIT 10 OFFSET 5" },
  { sql: 'SELECT "region" FROM orders LIMIT 1' },
  { sql: "SELECT region, COUNT(*) AS n -- comment\nFROM orders /* block */ GROUP BY region ORDER BY n DESC", tied: true },
  { sql: "SELECT id % 10 AS bucket, COUNT(*) AS n FROM orders GROUP BY id % 10 ORDER BY bucket" },
  { sql: "SELECT FLOOR(amount / 100) AS bucket, COUNT(*) AS n FROM orders GROUP BY FLOOR(amount / 100)" },
  { sql: "SELECT ROUND(AVG(amount), 2) AS avg FROM orders" },
  { sql: "SELECT ABS(MIN(amount)) AS m FROM orders" },
  { sql: "SELECT COALESCE(NULL, status, 'x') AS s FROM orders LIMIT 1" },
  { sql: "SELECT COUNT(*) AS rows, COUNT(status) AS non_null FROM orders" },
  { sql: "SELECT COUNT(*) AS n FROM customers WHERE id NOT IN (1, 2, 3)" },
  { sql: "SELECT COUNT(*) AS n FROM orders WHERE status IS DISTINCT FROM 'paid'" },
];

const unknownColumn = "SELECT region, AVG(LENGTH(name)) AS l FROM customers GROUP BY region";
const unsupported = [
  "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 5) SELECT n FROM seq",
  "SELECT CURRENT_DATE AS today",
  "SELECT region, status, COUNT(*) FROM orders GROUP BY ALL",
  "SELECT region, status, COUNT(*) AS n FROM orders GROUP BY GROUPING SETS ((region), (status), ())",
  "SELECT region, SUM(amount) AS total FROM orders GROUP BY ROLLUP(region)",
  "SELECT region, GROUP_CONCAT(DISTINCT status) AS statuses FROM orders GROUP BY region",
  "SELECT region, COUNT(*) FILTER (WHERE status = 'paid') AS paid FROM orders GROUP BY region",
  "SELECT id, FIRST_VALUE(amount) OVER (PARTITION BY customer_id ORDER BY id) AS first_amount FROM orders ORDER BY id LIMIT 5",
  "SELECT DISTINCT ON (customer_id) id, customer_id FROM orders ORDER BY customer_id, id DESC",
  "SELECT id, SUM(amount) OVER w AS s FROM orders WINDOW w AS (PARTITION BY region) ORDER BY id LIMIT 2",
];

it("covers 71 distinct reporting queries with explicit outcomes", () => {
  const corpus = [...supported.map(c => c.sql), unknownColumn, ...unsupported];
  expect(corpus).toHaveLength(71);
  expect(new Set(corpus).size).toBe(71);
});

it.each(supported)("report %# matches SQLite: $sql", compare);

it("rejects the missing customers.region column on both engines", () => {
  expect(() => db.prepare(unknownColumn)).toThrow(/no such column: region/);
  expect(() => client.query({ state, sql: unknownColumn })).toThrow(expect.objectContaining({ code: "InvalidQuery" }));
});

it.each(unsupported)("report refuses unsupported SQL: %s", sql => {
  expect(() => client.query({ state, sql })).toThrow(expect.objectContaining({ code: "InvalidQuery" }));
});

const dialect: Case[] = [
  { sql: "SELECT segment, AVG(LENGTH(name)) AS l FROM customers GROUP BY segment ORDER BY segment" },
  { sql: "SELECT region, COUNT(DISTINCT status) AS n, SUM(DISTINCT customer_id) AS total FROM orders GROUP BY region ORDER BY region" },
  { sql: "SELECT status, status IN ('paid', NULL) AS included, status NOT IN ('paid', NULL) AS excluded FROM orders ORDER BY id LIMIT 4" },
  { sql: "SELECT status, status NOT BETWEEN 'paid' AND 'pending' AS outside, status IS NOT DISTINCT FROM NULL AS missing FROM orders ORDER BY id LIMIT 4" },
  { sql: "SELECT status, status IN (SELECT status FROM orders WHERE id <= 4) AS member, status NOT IN (SELECT status FROM orders WHERE id = 4) AS other FROM orders ORDER BY id LIMIT 4" },
  { sql: "SELECT id FROM orders WHERE status NOT IN (SELECT status FROM orders WHERE id < 0) ORDER BY id LIMIT 4" },
  { sql: "SELECT c.id FROM customers AS c WHERE NOT EXISTS (SELECT 1 FROM products AS p WHERE p.id = c.id) ORDER BY c.id" },
  { sql: "SELECT c.id FROM products AS p RIGHT JOIN customers AS c ON p.id = c.id WHERE p.id IS NULL ORDER BY c.id" },
  {
    sql: `WITH a AS (SELECT id, status FROM orders WHERE id <= 4),
      b AS (SELECT id, status FROM orders WHERE id BETWEEN 7 AND 10)
      SELECT a.id AS a_id, b.id AS b_id FROM a FULL OUTER JOIN b ON a.status = b.status ORDER BY a_id, b_id`,
  },
  {
    sql: "SELECT 'a_é%' LIKE 'a!__!%' ESCAPE '!' AS exact, 'A%tail' ILIKE 'a!%%' ESCAPE '!' AS folded, NULL NOT LIKE '%' AS unknown",
    sqlite: "SELECT 'a_é%' LIKE 'a!__!%' ESCAPE '!' AS exact, 'A%tail' LIKE 'a!%%' ESCAPE '!' AS folded, NULL NOT LIKE '%' AS unknown",
  },
  { sql: "SELECT CASE status WHEN NULL THEN 'null' WHEN 'paid' THEN 'settled' WHEN 'pending' THEN 'open' ELSE 'other' END AS label FROM orders ORDER BY id LIMIT 4" },
  { sql: "SELECT CAST('9007199254740993' AS INTEGER) AS wide, CAST('7.25' AS REAL) AS rate, CAST(NULL AS TEXT) AS missing" },
  { sql: "SELECT CONCAT(UPPER(TRIM('  ab  ')), NULL, LOWER('CD')) AS label, REPLACE('xx-x', 'x', 'yz') AS expanded, LENGTH('a𐀀é') AS size, SUBSTR('a𐀀é', 2, 1) AS part" },
  { sql: "SELECT ABS(-7) AS magnitude, FLOOR(-1.25) AS down, CEIL(-1.25) AS up, ROUND(12.375, 2) AS rounded" },
  {
    sql: "SELECT COUNT(*) AS n FROM orders WHERE DATE(created_day) < DATE '2025-01-15'",
    sqlite: `SELECT COUNT(*) AS n FROM orders WHERE date(${isoDay}) < date('2025-01-15')`,
  },
  {
    sql: "SELECT DATE_TRUNC('month', '2024-02-29') AS m, EXTRACT(day FROM '2024-02-29') AS d, EXTRACT(minute FROM '2024-02-29T13:14:15') AS minute",
    sqlite: "SELECT date('2024-02-29', 'start of month') AS m, CAST(strftime('%d', '2024-02-29') AS INTEGER) AS d, CAST(strftime('%M', '2024-02-29T13:14:15') AS INTEGER) AS minute",
  },
  {
    sql: "SELECT '?' AS literal, ? AS note, ? AS wide, ? AS missing FROM orders WHERE id BETWEEN ? AND ? ORDER BY id",
    params: ["O'Brien ?", 9007199254740993n, null, 1n, 2n],
  },
  {
    sql: "SELECT id, COALESCE(NULLIF(status, ?), ?) AS label FROM orders WHERE region IN (?, ?) ORDER BY id LIMIT 8",
    params: ["paid", "other", "north", "west"],
  },
];

it.each(dialect)("dialect %# matches SQLite: $sql", compare);

it("keeps quoted names and rounds nonterminating decimal means and margins", () => {
  const tableData = table("Sales Lines", { "Net Profit": "decimal", Sales: "decimal" }, [
    ["1.00", "1.00"], ["2.00", "1.00"], ["2.00", "1.00"],
  ]);
  const { state } = client.apply({
    state: empty, baseTx: empty.tx, ctx, edits: [{ op: "putTable", table: tableData }],
  });
  const sql = `SELECT AVG("Net Profit") AS "Average Profit",
    SUM("Net Profit") / NULLIF(SUM("Sales"), 0) AS "Profit Margin" FROM "Sales Lines"`;
  const statement = db.prepare(sql);
  statement.setReturnArrays(true);
  const { columns, rows } = client.query({ state, sql });
  const mean = { kind: "decimal", value: "1.6666666666666666666666666667" };
  expect(rows).toStrictEqual([[mean, mean]]);
  expect(columns).toStrictEqual(statement.columns().map(column => column.name));
  expect(rows.map(row => row.map(c => c.kind === "decimal" ? Number(c.value) : null))).toStrictEqual(statement.all());
});

it("rounds decimal division ties to the even coefficient at the scale limit", () => {
  const unit = `0.${"0".repeat(27)}`;
  const sql = `SELECT DECIMAL '${unit}5' / 2 AS down, DECIMAL '${unit}7' / 2 AS up`;
  expect(client.query({ state, sql }).rows).toStrictEqual([[
    { kind: "decimal", value: `${unit}2` }, { kind: "decimal", value: `${unit}4` },
  ]]);
});
