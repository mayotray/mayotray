import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostError } from "@mayotray/host";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { createSqliteStore as nodeStore } from "@mayotray/host/sqlite/node";

assert.equal(createSqliteStore, nodeStore);
const cwd = process.cwd();
const root = mkdtempSync(join(tmpdir(), "mayotray-paths-"));
try {
  const work = join(root, "work");
  mkdirSync(work);
  process.chdir(work);
  const secret = join(root, "secret.db");
  for (const path of [
    "file:notes.db", "file:%2E%2E/secret.db", `file:${encodeURIComponent(secret)}`,
    "file:notes.db?mode=ro", "file:notes.db?nolock=1", "file::memory:?cache=shared",
  ]) {
    assert.throws(() => createSqliteStore({ path }), error => error instanceof HostError && error.code === "InvalidPath");
  }
  assert.equal(existsSync("notes.db"), false);
  assert.equal(existsSync(secret), false);

  for (const path of ["notes.db", "FILE:notes.db", "tenant%2F..%2Fsecret.db", "notes.db?mode=ro", ":memory:"]) {
    using store = createSqliteStore({ path });
    store.database.exec("CREATE TABLE writable (id INTEGER)");
    assert.equal(existsSync(path), path !== ":memory:");
  }

  writeFileSync("corrupt.db", "not a SQLite database");
  for (const path of ["missing/notes.db", "corrupt.db"]) {
    assert.throws(() => createSqliteStore({ path }), error =>
      error instanceof HostError && error.code === "SqliteOpenFailed" && error.cause instanceof Error);
  }
} finally {
  process.chdir(cwd);
  rmSync(root, { recursive: true, force: true });
}
