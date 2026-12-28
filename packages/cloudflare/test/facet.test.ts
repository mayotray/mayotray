import { expect, it } from "vitest";
import { exportCacheKey, readThroughExport, routeDocument } from "../src/index.js";
import type { ExportBucket } from "../src/index.js";

it("authorizes and resolves the stable document name before resolving a standalone stub", async () => {
  const names: string[] = [];
  const objects = { getByName: (name: string) => names.push(name) };
  const authorize = async (input: { allowed: boolean; doc: string }) => input.allowed ? input.doc : null;
  const dispatch = (stub: number, doc: string) => [stub, doc];
  const stable = '["tenant","kit","source","incarnation"]';
  await expect(routeDocument({ allowed: false, doc: stable }, authorize, objects, dispatch))
    .rejects.toMatchObject({ code: "Forbidden" });
  expect(names).toEqual([]);
  await expect(routeDocument({ allowed: true, doc: stable }, authorize, objects, dispatch)).resolves.toEqual([1, stable]);
  expect(names).toEqual([stable]);
});

it("lazily fills and reuses isolated R2 export keys", async () => {
  const data = new Map<string, ArrayBuffer>();
  const operations: string[] = [];
  const bucket: ExportBucket = {
    async get(key) {
      operations.push(`get ${key}`);
      const bytes = data.get(key);
      return bytes ? { arrayBuffer: async () => bytes.slice(0) } : null;
    },
    async put(key, bytes) {
      operations.push(`put ${key}`);
      data.set(key, bytes.slice(0));
    },
  };
  const identity = { doc: "tenant/book", tx: "9007199254740993", digest: "a".repeat(64), format: "csv" };
  const variants = [identity, { ...identity, tx: "9007199254740994" }, { ...identity, digest: "b".repeat(64) },
    { ...identity, doc: "tenant/other" }, { ...identity, format: "xlsx" }];
  const keys = await Promise.all(variants.map(exportCacheKey));
  expect(new Set(keys).size).toBe(variants.length);
  expect(operations).toEqual([]);
  const encoder = new TextEncoder();
  for (const [index, variant] of variants.entries()) {
    const bytes = encoder.encode(String(index)).buffer;
    await expect(readThroughExport(bucket, variant, () => bytes)).resolves.toEqual(bytes);
    await expect(readThroughExport(bucket, { ...variant }, () => { throw new Error("cache hit must not render"); }))
      .resolves.toEqual(bytes);
  }
  expect(operations).toEqual(keys.flatMap(key => [`get ${key}`, `put ${key}`, `get ${key}`]));
});
