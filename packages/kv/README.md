# @mayotray/kv

Storage infrastructure for ordered byte records. The browser-safe entry point supplies memory storage. SQLite uses Node 24.

```sh
npm install @mayotray/kv
```

```ts
import { createMemoryKV } from "@mayotray/kv"
import { createSqliteKV } from "@mayotray/kv/sqlite"

const scratch = createMemoryKV()
using disk = createSqliteKV({ path: "app.sqlite" })
const key = ["workspace", "preferences", "color"]
const encode = (s: string) => new TextEncoder().encode(s)
const initial = await disk.putIfAbsent(key, encode("blue"))
const outcome = await disk.commit(
  [{ key, version: initial.version }],
  [{ key, value: encode("green") }]
)
```

## Semantics

Keys are nonempty tuples of well-formed strings. Components compare by UTF-8 byte order. An empty scan prefix selects every key. Scans match whole components. Use `after` for an exclusive cursor, `limit` for a page and `reverse` for descending order.

`get` returns a detached value and opaque version or null. `putIfAbsent` returns the winning entry. `put` replaces a value. `delete` removes it. A new write after deletion gets a fresh version. A check against null requires absence. All checks and writes in a commit succeed together or return `conflict`. Each key can appear once in each list.

Use `await disk.read(reader => reader.scan(["workspace"]))` for a consistent snapshot. The callback is synchronous. The reader expires when the callback returns. Close the owning connection after all operations finish.

## Trust Boundary

The caller authorizes file paths, namespaces, keys, sizes and access. Tuple prefixes provide grouping. They confer no permissions. Use a dedicated database or protect the internal tables against direct changes. SQLite uses WAL and full synchronous commits. Memory lasts for the instance. These adapters do not provide replication or encryption.
