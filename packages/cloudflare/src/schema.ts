import { HostError } from "@mayotray/host";

type SqlValue = ArrayBuffer | string | number | null;

export interface SqliteBackend {
  readonly sql: {
    exec<T extends Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): Iterable<T>;
  };
  transactionSync<T>(callback: () => T): T;
}

const initialized = new WeakSet<SqliteBackend>();
const active = new WeakSet<SqliteBackend>();
const schemaVersion = 1;

export function transaction<T>(storage: SqliteBackend, run: () => T): T {
  if (active.has(storage)) return run();
  active.add(storage);
  try {
    return storage.transactionSync(run);
  } finally {
    active.delete(storage);
  }
}

export function initialize(storage: SqliteBackend): void {
  if (initialized.has(storage)) return;
  const { sql } = storage;
  storage.transactionSync(() => {
    sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT");
    sql.exec("CREATE TABLE IF NOT EXISTS retention (doc TEXT PRIMARY KEY, floor_key TEXT NOT NULL) STRICT");
    const [version] = sql.exec<{ value: number }>("SELECT value FROM meta WHERE key = ?", "schema_version");
    if (version) {
      if (version.value !== schemaVersion) throw new HostError("UnsupportedStorageSchema", { version: version.value });
      return;
    }
    sql.exec(`CREATE TABLE head (
      doc TEXT PRIMARY KEY, tx_key TEXT NOT NULL
        CHECK (length(tx_key) = 20 AND tx_key NOT GLOB '*[^0-9]*' AND tx_key <= '18446744073709551615'),
      digest TEXT NOT NULL, engine TEXT NOT NULL
    ) STRICT`);
    sql.exec(`CREATE TABLE live (
      doc TEXT NOT NULL, relation TEXT NOT NULL, key TEXT NOT NULL,
      part INTEGER NOT NULL CHECK (part >= 0 AND part < part_count),
      part_count INTEGER NOT NULL, body BLOB NOT NULL CHECK (length(body) BETWEEN 1 AND 262144),
      PRIMARY KEY (doc, relation, key, part)
    ) STRICT, WITHOUT ROWID`);
    sql.exec(`CREATE TABLE journal (
      doc TEXT NOT NULL, tx_key TEXT NOT NULL
        CHECK (length(tx_key) = 20 AND tx_key NOT GLOB '*[^0-9]*' AND tx_key <= '18446744073709551615'),
      part INTEGER NOT NULL CHECK (part >= 0 AND part < part_count),
      part_count INTEGER NOT NULL, body BLOB NOT NULL CHECK (length(body) BETWEEN 1 AND 262144),
      PRIMARY KEY (doc, tx_key, part)
    ) STRICT, WITHOUT ROWID`);
    sql.exec(`CREATE TABLE checkpoints (
      doc TEXT NOT NULL, tx_key TEXT NOT NULL
        CHECK (length(tx_key) = 20 AND tx_key NOT GLOB '*[^0-9]*' AND tx_key <= '18446744073709551615'),
      part INTEGER NOT NULL CHECK (part >= 0 AND part < part_count),
      part_count INTEGER NOT NULL, body BLOB NOT NULL CHECK (length(body) BETWEEN 1 AND 262144),
      PRIMARY KEY (doc, tx_key, part)
    ) STRICT, WITHOUT ROWID`);
    sql.exec(`CREATE TABLE receipts (
      doc TEXT NOT NULL, request_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      part INTEGER NOT NULL CHECK (part >= 0 AND part < part_count),
      part_count INTEGER NOT NULL, body BLOB NOT NULL CHECK (length(body) BETWEEN 1 AND 262144),
      PRIMARY KEY (doc, request_id, part)
    ) STRICT, WITHOUT ROWID`);
    sql.exec("INSERT INTO meta (key, value) VALUES (?, ?)", "schema_version", schemaVersion);
  });
  initialized.add(storage);
}
