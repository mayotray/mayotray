import { canonical, CutCatalog } from "@mayotray/host";
import { createHistory } from "@mayotray/history";
import { loadHistoryWasm } from "@mayotray/history/node";

// A local example of the two History ports. One immutable value per key.
// The host still owns all document revisions, receipts and checkpoints.
export function openHistory({ database }) {
  database.exec("CREATE TABLE IF NOT EXISTS review_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const get = database.prepare("SELECT value FROM review_kv WHERE key = ?");
  const put = database.prepare("INSERT INTO review_kv VALUES (?, ?) ON CONFLICT(key) DO NOTHING");
  function createOrGet(key, value) {
    put.run(key, value);
    return get.get(key).value;
  }
  const catalog = new CutCatalog({ storage: {
    async createOrGet(scope, name, manifest) {
      return createOrGet(canonical(["name", scope, name]), manifest);
    },
    async get(scope, name) { return get.get(canonical(["name", scope, name]))?.value ?? null; },
  } });
  return createHistory({ wasm: loadHistoryWasm(), catalog, archive: {
    async put(scope, id, slice) {
      const value = canonical(slice);
      if (createOrGet(canonical(["slice", scope, id]), value) !== value) throw new Error("ArchiveConflict");
    },
    async get(scope, id) {
      const row = get.get(canonical(["slice", scope, id]));
      return row && JSON.parse(row.value);
    },
  } });
}
