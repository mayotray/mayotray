export type Key = readonly string[];
export type Entry = { value: Uint8Array; version: string };
export type Check = { key: Key; version: string | null };
export type Write = { key: Key; value: Uint8Array } | { key: Key; delete: true };
export type Scan = { after?: Key; limit?: number; reverse?: boolean };
export interface SnapshotReader {
  get(key: Key): Entry | null;
  scan(prefix: Key, options?: Scan): [Key, Entry][];
}
export interface KeyValue {
  get(key: Key): Promise<Entry | null>;
  putIfAbsent(key: Key, value: Uint8Array): Promise<Entry>;
}
export interface TransactionalKV extends KeyValue {
  read<T>(fn: (reader: SnapshotReader) => T): Promise<T>;
  scan(prefix: Key, options?: Scan): Promise<[Key, Entry][]>;
  put(key: Key, value: Uint8Array): Promise<Entry>;
  delete(key: Key): Promise<void>;
  commit(checks: readonly Check[], writes: readonly Write[]): Promise<"committed" | "conflict">;
}

type Operation = [string, Uint8Array | null];
export interface Backend {
  transaction<T>(write: boolean, run: () => T): T;
  lookup(key: string): Entry | null;
  scan(start: string, after: string | undefined, limit: number, reverse: boolean): [string, Entry][];
  publish(batch: Operation[]): string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

// Hex digits sort above the component terminator. Empty segments and embedded NULs are distinct.
function encode(key: Key, prefix = false) {
  if (!Array.isArray(key) || (!prefix && !key.length)) throw new TypeError("InvalidKey");
  let text = "";
  for (const part of key) {
    if (typeof part !== "string" || !part.isWellFormed()) throw new TypeError("InvalidKey");
    for (const byte of encoder.encode(part)) text += hex[byte];
    text += "!";
  }
  return text;
}

function decode(text: string): Key {
  return text.slice(0, -1).split("!").map(part => {
    const bytes = new Uint8Array(part.length / 2);
    for (let i = 0; i < part.length; i += 2) bytes[i / 2] = parseInt(part.slice(i, i + 2), 16);
    return decoder.decode(bytes);
  });
}

function copy(value: Uint8Array) {
  if (!(value instanceof Uint8Array)) throw new TypeError("InvalidBytes");
  return new Uint8Array(value);
}
const detach = ({ value, version }: Entry): Entry => ({ value: copy(value), version });

export function connect(db: Backend): TransactionalKV {
  function scan(prefix: Key, { after, limit = Number.MAX_SAFE_INTEGER, reverse = false }: Scan = {}): [Key, Entry][] {
    const start = encode(prefix, true);
    const cursor = after === undefined ? undefined : encode(after);
    if ((cursor && !cursor.startsWith(start)) || !Number.isSafeInteger(limit) || limit < 0 ||
        typeof reverse !== "boolean") throw new TypeError("InvalidRange");
    return db.scan(start, cursor, limit, reverse).map(([key, entry]) => [decode(key), detach(entry)]);
  }
  function get(key: Key) {
    const entry = db.lookup(encode(key));
    return entry && detach(entry);
  }
  let active = false;
  function transaction<T>(write: boolean, fn: () => T): T {
    if (active) throw new Error("ReentrantTransaction");
    active = true;
    try { return db.transaction(write, fn); }
    finally { active = false; }
  }
  function put(key: Key, value: Uint8Array, absent: boolean) {
    const id = encode(key), bytes = copy(value);
    return transaction(true, () => {
      const existing = absent && db.lookup(id);
      if (existing) return detach(existing);
      return { version: db.publish([[id, bytes]]), value: copy(bytes) };
    });
  }
  return {
    async get(key) { return transaction(false, () => get(key)); },
    async scan(prefix, options) { return transaction(false, () => scan(prefix, options)); },
    async put(key, value) { return put(key, value, false); },
    async putIfAbsent(key, value) { return put(key, value, true); },
    async delete(key) {
      const id = encode(key);
      transaction(true, () => db.publish([[id, null]]));
    },
    async read(fn) {
      return transaction(false, () => {
        let open = true;
        const check = () => { if (!open) throw new Error("SnapshotClosed"); };
        try {
          const value = fn({
            get(key) { check(); return get(key); },
            scan(prefix, options) { check(); return scan(prefix, options); },
          });
          if (value instanceof Promise) {
            void value.catch(() => {});
            throw new TypeError("AsyncSnapshotCallback");
          }
          return value;
        } finally { open = false; }
      });
    },
    async commit(checks, writes) {
      const expected = new Map<string, string | null>();
      for (const { key, version } of checks) {
        const id = encode(key);
        if (expected.has(id) || !(version === null || typeof version === "string")) throw new TypeError("InvalidCheck");
        expected.set(id, version);
      }
      const batch = new Map<string, Uint8Array | null>();
      for (const change of writes) {
        const id = encode(change.key);
        if (batch.has(id) || ("delete" in change && (change.delete !== true || "value" in change))) {
          throw new TypeError("InvalidWrite");
        }
        batch.set(id, "delete" in change ? null : copy(change.value));
      }
      return transaction(true, () => {
        for (const [id, version] of expected) {
          if ((db.lookup(id)?.version ?? null) !== version) return "conflict";
        }
        if (batch.size) db.publish([...batch]);
        return "committed";
      });
    },
  };
}
