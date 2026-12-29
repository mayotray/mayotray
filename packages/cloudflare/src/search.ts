import { canonical, HostError } from "@mayotray/host";
import type { Doc, Entry, Row } from "@mayotray/host";
import type { LinkElement, LinkPort } from "./link.js";
import { sameRevision } from "./revision.js";
import { transaction, type SqliteBackend } from "./schema.js";
import type { SqliteStorage } from "./sqlite.js";

type RowKey = Pick<Row, "relation" | "key">;
export type SearchHit = RowKey & { text: string };
export type SearchPosting = RowKey & { term: string; offset: number };

export interface SearchProjection {
  element(row: RowKey): LinkElement | null;
  text(row: Row): string | null;
}

const pageSize = 4096;

export class SqliteSearchIndex {
  constructor(
    private readonly storage: SqliteBackend,
    private readonly link: Pick<LinkPort, "projectSearchEvents">,
    private readonly projection: SearchProjection,
  ) {
    transaction(storage, () => {
      storage.sql.exec(`CREATE TABLE IF NOT EXISTS mayotray_search_keys (
        id INTEGER PRIMARY KEY, doc TEXT NOT NULL, relation TEXT NOT NULL, key TEXT NOT NULL,
        UNIQUE (doc, relation, key)
      ) STRICT`);
      storage.sql.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS mayotray_search_fts
        USING fts5(text, tokenize = 'unicode61 remove_diacritics 2')`);
      storage.sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS mayotray_search_vocab USING fts5vocab(mayotray_search_fts, instance)");
    });
  }

  #put(doc: Doc, row: RowKey, body: string | null): void {
    const { sql } = this.storage;
    const { relation, key } = row;
    const text = body === null ? null : this.projection.text({ relation, key, body });
    const [prior] = sql.exec<{ id: number }>(
      "SELECT id FROM mayotray_search_keys WHERE doc = ? AND relation = ? AND key = ?", doc, relation, key,
    );
    if (prior) sql.exec("DELETE FROM mayotray_search_fts WHERE rowid = ?", prior.id);
    if (!text) {
      if (prior) sql.exec("DELETE FROM mayotray_search_keys WHERE id = ?", prior.id);
      return;
    }
    const id = prior ?? [...sql.exec<{ id: number }>(
      "INSERT INTO mayotray_search_keys (doc, relation, key) VALUES (?, ?, ?) RETURNING id", doc, relation, key,
    )][0]!;
    sql.exec("INSERT INTO mayotray_search_fts (rowid, text) VALUES (?, ?)", id.id, text);
  }

  projectCommit(doc: Doc, { revision, patch }: Entry): void {
    const changes = new Map<string, { element: LinkElement; row: typeof patch[number] }>();
    for (const row of patch) {
      const element = this.projection.element(row);
      if (element === null) continue;
      const key = canonical(element);
      if (changes.has(key)) throw new HostError("InvalidSearchProjection");
      changes.set(key, { element, row });
    }
    const changed = [...changes.values()];
    for (let start = 0; start < changed.length; start += pageSize) {
      const page = changed.slice(start, start + pageSize);
      const events = this.link.projectSearchEvents({
        sourceDoc: doc, sourceRev: revision, changes: page.map(({ element }) => ({ element })),
      });
      for (const event of events) {
        const key = canonical(event.endpoint.element);
        const change = changes.get(key);
        if (!change || event.endpoint.doc !== doc || !sameRevision(event.revision, revision)) {
          throw new HostError("InvalidSearchProjection");
        }
        changes.delete(key);
        this.#put(doc, change.row, change.row.after);
      }
    }
    if (changes.size) throw new HostError("InvalidSearchProjection");
  }

  search(doc: Doc, match: string, limit = 50): SearchHit[] {
    if (typeof match !== "string" || !match.trim() || match.includes("\0") || !match.isWellFormed() ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 1024) throw new HostError("InvalidRequest");
    try {
      return [...this.storage.sql.exec<SearchHit>(`SELECT k.relation, k.key, f.text FROM mayotray_search_fts f
        JOIN mayotray_search_keys k ON k.id = f.rowid WHERE k.doc = ? AND mayotray_search_fts MATCH ?
        ORDER BY k.relation, k.key LIMIT ?`, doc, match, limit)];
    } catch (cause) {
      if (cause instanceof HostError) throw cause;
      const invalid = cause instanceof Error &&
        /fts5: syntax error|unterminated string|no such column:|expected integer, got|unknown special query:|fts5 expression tree is too large/i.test(cause.message);
      throw new HostError(invalid ? "InvalidRequest" : "SearchFailed", {}, { cause });
    }
  }

  logicalImage(doc: Doc): { rows: SearchHit[]; postings: SearchPosting[] } {
    const { sql } = this.storage;
    return {
      rows: [...sql.exec<SearchHit>(`SELECT k.relation, k.key, f.text FROM mayotray_search_keys k
        JOIN mayotray_search_fts f ON f.rowid = k.id WHERE k.doc = ? ORDER BY k.relation, k.key`, doc)],
      postings: [...sql.exec<SearchPosting>(`SELECT k.relation, k.key, v.term, v.offset FROM mayotray_search_vocab v
        JOIN mayotray_search_keys k ON k.id = v.doc WHERE k.doc = ? ORDER BY k.relation, k.key, v.term, v.offset`, doc)],
    };
  }

  rebuildSearchIndex(doc: Doc, source: Pick<SqliteStorage, "readRows">): void {
    transaction(this.storage, () => {
      const rows = source.readRows(doc);
      const { sql } = this.storage;
      sql.exec("DELETE FROM mayotray_search_fts WHERE rowid IN (SELECT id FROM mayotray_search_keys WHERE doc = ?)", doc);
      sql.exec("DELETE FROM mayotray_search_keys WHERE doc = ?", doc);
      for (const row of rows) {
        if (this.projection.element(row) !== null) this.#put(doc, row, row.body);
      }
    });
  }
}
