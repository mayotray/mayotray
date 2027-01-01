import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { rolldown } from "rolldown";
import { expect, it } from "vitest";
import { workerd } from "./workerd-executable.js";

const workerClass = `
import { createWasmBrainPort } from "@mayotray/host";
import { StoredDocument as Fixture } from "./workerd/stored-document.mjs";
import brain from "./mayotray_brain.wasm";

export class StoredDocument extends Fixture {
  brainProbe() { return createWasmBrainPort(brain).window({ after: "0", through: "2" }); }
  evict() { this.ctx.abort("standalone test eviction"); }
  inspect(query, ...bindings) { return this.ctx.storage.sql.exec(query, ...bindings).toArray(); }
}
`;

const testWorker = `
import { DurableObject } from "cloudflare:workers";
import { canonical, createWasmBrainPort } from "@mayotray/host";
import { runStorageAdapterSuite } from "@mayotray/host/testing";
import { facetDocuments, routeDocument, routedStorage } from "cloudflare-host";
import dynamicClass from "./facet.txt";
import brain from "./mayotray_brain.wasm";

import { StoredDocument } from "object-fixture";
import { assertRpcSurface, storageMethods } from "./workerd/rpc-surface.mjs";
export { StoredDocument };

function equal(actual, expected) {
  const value = canonical(JSON.parse(JSON.stringify(actual)));
  if (value !== canonical(JSON.parse(JSON.stringify(expected)))) throw new Error("Unexpected result: " + value.slice(0, 250));
}

async function rejects(promise, message) {
  try {
    await promise;
  } catch (error) {
    if (!String(error).includes(message)) throw error;
    return;
  }
  throw new Error("Expected rejection: " + message);
}

export class Supervisor extends DurableObject {
  objects = facetDocuments({
    facets: this.ctx.facets,
    loader: this.env.LOADER,
    codeId: "cloudflare-test-v1",
    className: "StoredDocument",
    code: () => ({
      compatibilityDate: "2026-12-23",
      mainModule: "facet.js",
      modules: { "facet.js": dynamicClass, "mayotray_brain.wasm": brain },
    }),
  });
  invoke(input, method, args) {
    return routeDocument(input, input => input.token === "trusted" ? input.doc : null,
      this.objects, (stub, doc) => method === "inject" || method === "inspect"
        ? stub[method](...args)
        : stub[method](doc, ...args));
  }
  async restart(doc) {
    const stale = this.objects.getByName(doc);
    const before = await stale.identity();
    this.ctx.facets.abort(doc, new Error("facet test eviction"));
    await rejects(stale.identity(), "facet test eviction");
    const after = await this.objects.getByName(doc).identity();
    if (before === after) throw new Error("Facet instance was not evicted");
  }
  parentTables() {
    return this.ctx.storage.sql.exec("SELECT name FROM sqlite_schema WHERE name = ?", "head").toArray();
  }
}

export const sqliteRpcSurface = {
  test() {
    assertRpcSurface(StoredDocument, [...storageMethods, "brainProbe", "evict", "inspect"]);
    assertRpcSurface(Supervisor, ["invoke", "restart", "parentTables"]);
  },
};

const source = '["tenant","sheet","source","incarnation-1"]';

function fixture(env, facets) {
  const name = crypto.randomUUID();
  const supervisor = facets ? env.SUPERVISOR.getByName(name) : null;
  let standalone = facets ? null : env.STANDALONE.getByName(name);
  const seen = new Set();
  function call(method, doc, ...args) {
    seen.add(doc);
    return supervisor
      ? supervisor.invoke({ token: "trusted", doc }, method, args)
      : standalone[method](doc, ...args);
  }
  function adapter() {
    return routedStorage(doc => ({
      head: () => call("head", doc),
      historyIdentity: () => call("historyIdentity", doc),
      receipt: (_, id) => call("receipt", doc, id),
      load: (_, tx) => call("load", doc, tx),
      range: (_, after, through, includeCommit) => call("range", doc, after, through, includeCommit),
      commit: (_, proposal) => call("commit", doc, proposal),
    }));
  }
  return {
    storage: adapter(),
    createBrain: () => createWasmBrainPort(brain),
    async reopen() {
      if (supervisor) {
        for (const doc of seen) await supervisor.restart(doc);
      } else {
        const before = await standalone.identity();
        await rejects(standalone.evict(), "standalone test eviction");
        standalone = env.STANDALONE.getByName(name);
        if (before === await standalone.identity()) throw new Error("Standalone DO instance was not evicted");
      }
      return adapter();
    },
    inject: fault => supervisor
      ? supervisor.invoke({ token: "trusted", doc: source }, "inject", [fault])
      : standalone.inject(fault),
    async corrupt(doc, fault) {
      const text = await call("damage", doc, fault);
      return () => call("restore", doc, fault, text);
    },
  };
}

async function suite(env, facets) {
  try {
    await runStorageAdapterSuite(() => fixture(env, facets));
  } catch (error) {
    throw new Error(error.message + ": " + error.cause?.stack);
  }
}
export const standaloneSuite = { test: (_, env) => suite(env, false) };
export const facetSuite = { test: (_, env) => suite(env, true) };

function revision(tx) { return { tx, digest: "a".repeat(64), engine: "test/1" }; }
function proposal(tx, base, requestId, before, after, snapshot = false) {
  const next = revision(tx);
  const row = { relation: "row'--", key: '["key","x"]' };
  const entry = { base, revision: next, build: "test", tier: "test", operation: "{}", context: "{}", diff: null,
    patch: before === after ? [] : [{ ...row, before, after }] };
  const receipt = { requestId, fingerprint: "b".repeat(64), tx, result: after ?? "null" };
  return { entry, receipt, ...(snapshot ? { checkpoint: { revision: next, rows: after === null ? [] : [{ ...row, body: after }] } } : {}) };
}

export const facetRouting = {
  async test(_, env) {
    const parent = env.SUPERVISOR.getByName("route");
    const left = { token: "trusted", doc: "tenant/left" };
    const right = { token: "trusted", doc: "tenant/right" };
    await rejects(parent.invoke({ ...left, token: "untrusted" }, "commit",
      [proposal("0", null, "id", null, "1", true)]), "Forbidden");
    equal(await parent.invoke(left, "head", []), null);
    await rejects(parent.invoke(left, "historyIdentity", []), "SourceUnavailable");
    equal(await parent.invoke(left, "brainProbe", []), { after: "0", through: "2", count: 2 });
    for (const [route, value] of [[left, "1"], [right, "2"]]) {
      equal((await parent.invoke(route, "commit", [proposal("0", null, "id", null, value, true)])).kind, "committed");
    }
    for (const [route, value] of [[left, "1"], [right, "2"]]) {
      equal(await parent.invoke(route, "receipt", ["id"]), proposal("0", null, "id", null, value, true).receipt);
      equal(await parent.invoke(route, "inspect", ["SELECT doc FROM head"]), [{ doc: route.doc }]);
    }
    const identity = await parent.invoke(left, "historyIdentity", []);
    if (identity === await parent.invoke(right, "historyIdentity", [])) throw new Error("Facets shared a document identity");
    await parent.restart(left.doc);
    equal(await parent.invoke(left, "historyIdentity", []), identity);
    equal(await parent.parentTables(), []);
  },
};

export const chunkAndRollback = {
  async test(_, env) {
    const stub = env.STANDALONE.getByName("chunk");
    const doc = "doc' --";
    const payload = canonical("x".repeat(262142) + "🥚".repeat(70000));
    const first = proposal("0", null, "init", null, payload, true);
    equal(await stub.commit(doc, first), { kind: "committed", receipt: first.receipt });
    equal(await stub.load(doc), { checkpoint: first.checkpoint, tail: [], at: first.entry.revision });
    equal(await stub.receipt(doc, "init"), first.receipt);
    const live = "SELECT part, part_count, length(body) AS bytes FROM live WHERE doc = ? ORDER BY part";
    const statements = [
      live,
      "SELECT part, part_count, length(body) AS bytes FROM journal WHERE doc = ? ORDER BY part",
      "SELECT part, part_count, length(body) AS bytes FROM checkpoints WHERE doc = ? ORDER BY part",
      "SELECT part, part_count, length(body) AS bytes FROM receipts WHERE doc = ? ORDER BY part",
    ];
    const inspect = () => Promise.all(statements.map(query => stub.inspect(query, doc)));
    const baseline = await inspect();
    for (const parts of baseline) {
      if (parts.length < 2) throw new Error("Expected more than one part");
      for (const [index, part] of parts.entries()) {
        if (part.part !== index || part.part_count !== parts.length || part.bytes < 1 || part.bytes > 262144) {
          throw new Error("Invalid chunk boundary or part count");
        }
      }
    }
    const next = proposal("1", first.entry.revision, "next", payload, canonical("y" + JSON.parse(payload)), true);
    await stub.inject("duringCommit");
    await rejects(stub.commit(doc, next), "UNIQUE constraint failed");
    equal(await inspect(), baseline);
    equal(await stub.head(doc), first.entry.revision);
    equal(await stub.receipt(doc, "next"), null);
    await rejects(stub.commit(doc, proposal("1", first.entry.revision, "wrong", "true", "false")), "CorruptHistory");
    equal(await inspect(), baseline);
    const nextKey = "1".padStart(20, "0");
    await stub.inspect("INSERT INTO journal (doc, tx_key, part, part_count, body) VALUES (?, ?, ?, ?, ?)",
      doc, nextKey, 9, 10, new Uint8Array([1]).buffer);
    await rejects(stub.commit(doc, next), "CorruptHistory");
    await stub.inspect("DELETE FROM journal WHERE doc = ? AND tx_key = ?", doc, nextKey);
    equal(await inspect(), baseline);
    equal(await stub.commit(doc, next), { kind: "committed", receipt: next.receipt });
    equal(await stub.range(doc, "0", "1"), [next.entry]);
    equal(await stub.commit(doc, first), { kind: "duplicate", receipt: first.receipt });
    equal(await stub.commit(doc, { ...first, receipt: { ...first.receipt, fingerprint: "c".repeat(64) } }), { kind: "mismatch" });
    await stub.inspect("DELETE FROM checkpoints WHERE doc = ? AND tx_key = ? AND part = ?", doc, nextKey, 1);
    equal(await stub.load(doc), { checkpoint: first.checkpoint, tail: [next.entry], at: next.entry.revision });
    await stub.inspect("DELETE FROM receipts WHERE doc = ? AND request_id = ? AND part = ?", doc, "init", 1);
    await rejects(stub.receipt(doc, "init"), "CorruptHistory");
    await stub.inspect("DELETE FROM journal WHERE doc = ? AND tx_key = ? AND part = ?", doc, nextKey, 1);
    await rejects(stub.range(doc, "0", "1"), "CorruptHistory");
  },
};

export const exactTxOrdering = {
  async test(_, env) {
    const stub = env.STANDALONE.getByName("ordering");
    for (const start of [8n, 9007199254740990n, 9999999999999999998n, 18446744073709551613n]) {
      const doc = String(start);
      const key = doc.padStart(20, "0");
      await stub.inspect("INSERT INTO head (doc, tx_key, digest, engine) VALUES (?, ?, ?, ?)",
        doc, key, "a".repeat(64), "test/1");
      const parent = proposal(doc, revision(String(start - 1n)), "parent", null, null).entry;
      await stub.inspect("INSERT INTO journal (doc, tx_key, part, part_count, body) VALUES (?, ?, 0, 1, ?)",
        doc, key, new TextEncoder().encode(canonical(parent)).buffer);
      const entries = [];
      for (let tx = start + 1n; tx <= start + 2n; tx++) {
        const next = proposal(String(tx), revision(String(tx - 1n)), "tx" + tx, null, null, true);
        equal((await stub.commit(doc, next)).kind, "committed");
        entries.push(next.entry);
      }
      const through = String(start + 2n);
      equal(await stub.range(doc, doc, through), entries);
      equal(await stub.range(doc, through, through), []);
      equal(await stub.load(doc, String(start + 1n)),
        { checkpoint: { revision: entries[0].revision, rows: [] }, tail: [], at: entries[0].revision });
      equal(await stub.inspect("SELECT tx_key FROM journal WHERE doc = ? ORDER BY tx_key", doc),
        [{ tx_key: key }, ...entries.map(entry => ({ tx_key: entry.revision.tx.padStart(20, "0") }))]);
    }
  },
};
`;

const config = `
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (services = [
  (name = "disk", disk = (writable = true)),
  (name = "test", worker = (
    compatibilityDate = "2026-12-23",
    durableObjectStorage = (localDisk = "disk"),
    durableObjectNamespaces = [
      (className = "StoredDocument", uniqueKey = "standalone-test", enableSql = true),
      (className = "Supervisor", uniqueKey = "supervisor-test", enableSql = true)
    ],
    bindings = [
      (name = "STANDALONE", durableObjectNamespace = (className = "StoredDocument")),
      (name = "SUPERVISOR", durableObjectNamespace = (className = "Supervisor")),
      (name = "LOADER", workerLoader = ())
    ],
    modules = [
      (name = "worker.mjs", esModule = embed "worker.mjs"),
      (name = "facet.txt", text = embed "facet.txt"),
      (name = "mayotray_brain.wasm", wasm = embed "mayotray_brain.wasm")
    ]
  ))
]);
`;

async function bundle(input: string, path: string) {
  const modules: Record<string, string> = { "test-worker": testWorker, "object-fixture": workerClass };
  const src = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const build = await rolldown({
    input,
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    platform: "neutral",
    external: ["cloudflare:workers", "./facet.txt", "./mayotray_brain.wasm"],
    plugins: [{
      name: "test-workers",
      resolveId(id) {
        if (id === "cloudflare-host") return src;
        if (Object.hasOwn(modules, id)) return fileURLToPath(new URL(`${id}.mjs`, import.meta.url));
      },
      load(id) {
        for (const [name, source] of Object.entries(modules)) {
          if (id === fileURLToPath(new URL(`${name}.mjs`, import.meta.url))) return source;
        }
      },
    }],
  });
  try {
    await build.write({ file: path, format: "esm" });
  } finally {
    await build.close();
  }
}

it("passes the portable durability suite and physical SQLite checks in workerd", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mayotray-workerd-"));
  try {
    const disk = join(dir, "disk");
    await Promise.all([
      mkdir(disk),
      bundle("test-worker", join(dir, "worker.mjs")),
      bundle("object-fixture", join(dir, "facet.txt")),
      copyFile(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm")), join(dir, "mayotray_brain.wasm")),
      writeFile(join(dir, "test.capnp"), config),
    ]);
    const { stdout, stderr } = await promisify(execFile)(
      workerd, ["test", "--experimental", "--no-verbose", "-d", `disk=${disk}`, "test.capnp"],
      { cwd: dir, env: { ...process.env, PWD: dir }, timeout: 60_000 },
    );
    const output = stdout + stderr;
    for (const name of ["sqliteRpcSurface", "standaloneSuite", "facetSuite", "facetRouting", "chunkAndRollback", "exactTxOrdering"]) {
      expect(output).toMatch(new RegExp(`PASS.*${name}`));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 65_000);
