import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { Cell, Table } from "@mayotray/sql";
import { loadSql } from "@mayotray/sql/node";
import { afterAll, expect, it } from "vitest";

const db = new DatabaseSync(":memory:");
afterAll(() => db.close());

function cell(value: SQLOutputValue): Cell {
  if (value === null) return { kind: "blank" };
  if (typeof value === "bigint") return { kind: "i64Decimal", value: String(value) };
  if (typeof value === "string") return { kind: "text", value };
  if (typeof value === "number") {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value);
    return { kind: "floatBits", value: bytes.toString("hex") };
  }
  throw new Error("Unexpected blob in SQLite result");
}

function table(name: string, schema: Record<string, "i64" | "text" | "f64">, data: SQLOutputValue[][]): Table {
  const columns = Object.entries(schema).map(([name, type]) => ({ name, type }));
  const affinity = { i64: "INTEGER", text: "TEXT", f64: "REAL" };
  db.exec(`CREATE TABLE ${name} (${columns.map(c => `${c.name} ${affinity[c.type]}`).join(", ")})`);
  const insert = db.prepare(`INSERT INTO ${name} VALUES (${columns.map(() => "?").join(", ")})`);
  const rows = data.map((values, i) => {
    insert.run(...values);
    return { id: `r${String(i).padStart(2, "0")}`, values: values.map(cell) };
  });
  return { name, columns, rows };
}

function random(seed: number) {
  return (max: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % max;
  };
}

const next = random(0x73d8146e);
const labels = [null, "", "a", "A", "O'Brien", "é", "e\u0301", "\uE000", "𐀀"];
const entries = table("entries", {
  entry_id: "i64", team: "i64", score: "i64", units: "i64", label: "text", rate: "f64", ref: "i64",
}, [
  [1n, null, null, 0n, null, null, -9223372036854775808n],
  [2n, null, 3n, -1n, "O'Brien", 1.25, 9223372036854775807n],
  [3n, 1n, 2n, 1n, "a", 0.5, 9007199254740992n],
  [4n, 1n, 2n, 2n, "a", -0.5, 9007199254740993n],
  [5n, 9n, null, 0n, "", null, -9007199254740993n],
  [6n, 9n, null, 0n, "", null, -9007199254740992n],
  ...Array.from({ length: 24 }, (_, i) => [
    BigInt(i + 7), next(5) ? BigInt(next(4)) : null, next(4) ? BigInt(next(7) - 3) : null,
    BigInt(next(9) - 4), labels[next(labels.length)]!, next(4) ? (next(21) - 10) / 4 : null, BigInt(next(5)),
  ]),
]);
const teams = table("teams", { slot: "i64", bucket: "i64", title: "text" }, [
  [1n, null, "null key"], [2n, 1n, "alpha"], [3n, 1n, "beta"], [4n, 2n, null], [5n, 8n, "unused"],
]);
const client = loadSql();
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const empty = client.init({ ctx }).state;
const { state } = client.apply({
  state: empty, baseTx: empty.tx, ctx,
  edits: [{ op: "putTable", table: entries }, { op: "putTable", table: teams }],
});

function* queries() {
  yield "SELECT -0.0 AS neg_zero, -0.0 / 1.0 AS quotient, -9223372036854775808 AS smallest";
  yield "SELECT * FROM entries ORDER BY ref, entry_id";
  yield "SELECT entry_id, ref FROM entries WHERE ref > 9007199254740992 ORDER BY ref, entry_id";
  yield "SELECT entry_id, rate / 2 AS half FROM entries ORDER BY half, entry_id";
  yield "SELECT entry_id, CASE WHEN score < units THEN label END AS note FROM entries ORDER BY entry_id";
  yield "SELECT entry_id FROM entries WHERE score = NULL OR score <> NULL ORDER BY entry_id";
  yield "SELECT COUNT(*) AS n, COUNT(score) AS m, SUM(score) AS s, AVG(rate) AS a FROM entries WHERE entry_id < 0";
  yield "SELECT team, COUNT(score) AS n, SUM(score) AS s, AVG(rate) AS a FROM entries GROUP BY team ORDER BY team";
  yield "SELECT team, score, SUM(units) AS s FROM entries GROUP BY team, score HAVING SUM(units) <= 0 ORDER BY team, score";
  yield "SELECT team, COUNT(*) AS n, COUNT(slot) AS matches FROM entries LEFT JOIN teams ON team = bucket GROUP BY team ORDER BY team";
  yield "SELECT entry_id, label FROM entries ORDER BY label, entry_id LIMIT 0";
  yield "SELECT entry_id, label FROM entries ORDER BY label, entry_id LIMIT 3 OFFSET 40";
  yield "SELECT e.entry_id, t.slot FROM entries AS e LEFT JOIN teams AS t ON e.team = t.bucket AND t.slot > 2 ORDER BY entry_id, slot";
  yield "SELECT e.entry_id, t.slot FROM entries AS e LEFT JOIN teams AS t ON e.team = t.bucket WHERE t.slot IS NULL ORDER BY entry_id";
  yield "SELECT a.entry_id AS x, b.entry_id AS y FROM entries AS a INNER JOIN entries AS b ON a.team = b.team AND a.entry_id < b.entry_id ORDER BY x, y LIMIT 15";
  yield "WITH chosen AS (SELECT team, score FROM entries WHERE units > 0), totals AS (SELECT team, SUM(score) AS s FROM chosen GROUP BY team) SELECT team, s FROM totals ORDER BY s DESC, team";

  const pick = random(0xc46db15e);
  const orders = ["ASC", "DESC", "ASC NULLS LAST", "DESC NULLS FIRST"];
  const order = () => orders[pick(orders.length)]!;
  for (const predicate of [
    "team IS NULL", "team IS NOT NULL", "score IS NULL", "score IS NOT NULL", "score < 0", "score >= 0",
    "units <= score", "score <> units", "label = 'O''Brien' OR label = ''", "label > 'a'", "team = 1 OR team = 9",
    "NOT (team = 1 OR score < 0)", "score + units > 1", "units * 2 - score <= 3",
    "score IS NULL OR units > 0 AND team <> 2", "(score IS NULL OR units > 0) AND team <> 2",
  ]) {
    const filtered = `FROM entries WHERE ${predicate}`;
    yield `SELECT entry_id, score + units * 2 AS amount, (score + units) * 2 AS doubled ${filtered} ORDER BY amount ${order()}, entry_id`;
    yield `SELECT entry_id, CASE WHEN score IS NULL THEN 'missing' WHEN score < units THEN 'low' ELSE 'other' END AS band ${filtered} ORDER BY band, entry_id`;
    yield `SELECT COUNT(*) AS n, COUNT(score) AS m, MIN(label) AS lo, MAX(label) AS hi, AVG(rate) AS mean ${filtered}`;
    yield `WITH chosen AS (SELECT team, score ${filtered}) SELECT team, SUM(score) AS s FROM chosen GROUP BY team ORDER BY s ${order()}, team`;
    for (const join of ["INNER", "LEFT", "CROSS"]) {
      const on = join === "CROSS" ? "" : " ON e.team = t.bucket";
      yield `SELECT e.entry_id, t.slot, t.title FROM entries AS e ${join} JOIN teams AS t${on} WHERE ${predicate} ORDER BY title ${order()}, entry_id, slot LIMIT 12 OFFSET ${pick(4)}`;
    }
    for (const op of ["UNION", "UNION ALL", "INTERSECT", "EXCEPT"]) {
      yield `SELECT team, score ${filtered} ${op} SELECT team, score FROM entries WHERE units <= 0 ORDER BY team ${order()}, score`;
    }
    for (const key of ["team", "label", "units"]) {
      yield `SELECT DISTINCT ${key}, score ${filtered} ORDER BY ${key} ${order()}, score ${order()}`;
      yield `SELECT ${key}, COUNT(*) AS n, COUNT(score) AS m, SUM(score) AS s, MIN(score) AS lo, MAX(score) AS hi ${filtered} GROUP BY ${key} HAVING COUNT(*) >= ${1 + pick(3)} ORDER BY n DESC, ${key}`;
      yield `SELECT entry_id, ${key}, ref ${filtered} ORDER BY ${key} ${order()}, ref DESC, entry_id LIMIT ${1 + pick(8)} OFFSET ${pick(5)}`;
    }
  }

  for (const key of ["team", "label", "units"]) {
    for (const dir of orders) {
      const peers = `PARTITION BY ${key} ORDER BY score ${dir}`;
      const serial = `${peers}, entry_id DESC`;
      const running = `${serial} ROWS UNBOUNDED PRECEDING`;
      const tail = "FROM entries ORDER BY entry_id";
      yield `SELECT entry_id, ROW_NUMBER() OVER (${serial}) AS pos, RANK() OVER (${peers}) AS r, DENSE_RANK() OVER (${peers}) AS d ${tail}`;
      yield `SELECT entry_id, LAG(label) OVER (${serial}) AS prev, LEAD(score) OVER (${serial}) AS following_score ${tail}`;
      for (const frame of [peers, running]) {
        yield `SELECT entry_id, SUM(units) OVER (${frame}) AS s, COUNT(score) OVER (${frame}) AS n, AVG(rate) OVER (${frame}) AS a ${tail}`;
        yield `SELECT entry_id, MIN(score) OVER (${frame}) AS lo, MAX(score) OVER (${frame}) AS hi, COUNT(*) OVER (${frame}) AS total ${tail}`;
      }
    }
  }
}

const cases = [...queries()];
it("covers at least 300 distinct statements", () => {
  expect(new Set(cases).size).toBeGreaterThanOrEqual(300);
});

it.each(cases)("matches SQLite: %s", sql => {
  const statement = db.prepare(sql);
  statement.setReadBigInts(true);
  const columns = statement.columns().map(column => column.name);
  const rows = statement.all().map(row => columns.map(name => cell(row[name]!)));
  expect(client.query({ state, sql })).toStrictEqual({ tx: state.tx, columns, rows });
});
