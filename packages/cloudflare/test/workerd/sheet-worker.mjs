import { DurableObject } from "cloudflare:workers";
import { parseCanonical } from "@mayotray/host";
import { exportCacheKey, facetDocuments, readThroughExport, routeDocument } from "cloudflare-host";
import facetCode from "./sheet-facet.txt";
import table from "./tier1_table.wasm";
import full from "./tier3_full.wasm";
import buildBytes from "./tier3_full.bin";
import buildManifest from "./build-manifest.txt";
import { address, context, equal, expectReject, number, set, source, total, twice } from "./sheet-vectors.mjs";
import { assertRpcSurface } from "./rpc-surface.mjs";

export class Supervisor extends DurableObject {
  renders = 0;
  documents = this.#facets("SheetDocument");

  #facets(className) {
    return facetDocuments({
      facets: this.ctx.facets,
      loader: this.env.LOADER,
      codeId: "packaged-sheet",
      className,
      code: () => ({
        compatibilityDate: "2026-12-23",
        mainModule: "sheet-facet.js",
        modules: { "sheet-facet.js": facetCode, "tier1_table.wasm": table, "tier3_full.wasm": full },
      }),
    });
  }

  invoke(scope, doc, method, args) {
    return routeDocument({ scope, doc }, ({ scope, doc }) => this.#name(scope, doc), this.documents,
      stub => ["identity", "info", "inject", "activity"].includes(method)
        ? stub[method](...args)
        : stub[method](doc, ...args));
  }
  #name(scope, doc) { return JSON.stringify([scope, doc]); }
  async evict(scope, doc) {
    const name = this.#name(scope, doc);
    const stale = this.documents.getByName(name);
    const before = await stale.identity();
    this.ctx.facets.abort(name, new Error("sheet facet eviction"));
    await expectReject(stale.identity(), "sheet facet eviction");
    return before;
  }
  runSuite(storageSupervisor) {
    return this.#facets("AdapterSuiteRunner").getByName("adapter-suite-runner").run(storageSupervisor);
  }
  runPinnedRetention(storageSupervisor) {
    return this.#facets("AdapterSuiteRunner").getByName("pinned-retention-runner")
      .runPinnedRetention(storageSupervisor, JSON.parse(buildManifest).sha256, buildBytes);
  }
  async exportXlsx(scope, doc) {
    const stub = this.documents.getByName(this.#name(scope, doc));
    const { tx, digest } = await stub.head(doc);
    return readThroughExport(this.env.EXPORTS, { doc, tx, digest, format: "xlsx" }, async () => {
      const { revision, state } = await stub.snapshot(doc, tx);
      equal(revision.digest, digest);
      this.renders++;
      return this.env.XLSX.encode(state);
    });
  }
  exportCount() { return this.renders; }
}

async function lostReply(wb, supervisor) {
  const row = { ...address(1), height: 1, width: 3 };
  equal(await wb("info"), { abi: 1, engine: "mayotray.sheet/1", schema: 1, tier: "tier1_table", tzVersion: "2026e" });
  await wb("create", { requestId: "create", ctx: context });
  await wb("edit", { requestId: "setup", baseTx: "0", edits: [set(1, "2"), set(2, twice), set(3, total)] });
  equal(await wb("cells", row), { tx: "1", rows: [[2, 4, 6].map(number)] });
  const prior = await wb("diskImage");
  const command = { requestId: "lost", baseTx: "1", edits: [set(1, "3")] };
  const unknown = { code: "CommitUnknown", details: { requestId: command.requestId } };

  const priorWrites = (await wb("activity")).rowsWritten;
  await wb("inject", "duringCommit");
  equal(await wb("interruptedEdit", command), unknown);
  if ((await wb("activity")).rowsWritten <= priorWrites) throw new Error("Transaction did not reach SQLite writes");
  equal(await wb("diskImage"), prior);
  equal(await wb("receipt", command.requestId), null);
  equal(await wb("cells", row), { tx: "1", rows: [[2, 4, 6].map(number)] });

  await wb("inject", "afterCommit");
  equal(await wb("interruptedEdit", command), unknown);
  const original = await wb("receipt", command.requestId);
  const committed = await wb("diskImage");
  const stale = await supervisor.evict("xlsx", source);
  equal(await wb("edit", command), original.result);
  if (await wb("identity") === stale) throw new Error("Lost-reply retry used the old Facet");
  equal(await wb("activity"), { sheetCalls: 0, commits: 0, loads: 0, samples: 0, reused: 1, rowsWritten: 0 });
  equal(await wb("diskImage"), committed);
  equal(await wb("receipt", command.requestId), original);

  const receipt = parseCanonical(original.result).value;
  const expectChanges = (changes, before, after, cols) =>
    equal(changes.map(change => [change.col, change.before, change.after]),
      cols.map((col, i) => [col, number(before[i]), number(after[i])]));
  equal(receipt.tx, "2");
  equal(receipt.counts, { changedInputs: 1, recomputedDependents: 2 });
  expectChanges(receipt.changes.changedInputs, [2], [3], [1]);
  expectChanges(receipt.changes.recomputedDependents, [4, 6], [6, 9], [2, 3]);
  equal((await wb("range", "1", "2")).map(entry => entry.revision.tx), ["2"]);
  equal(await wb("cells", row), { tx: "2", rows: [[3, 6, 9].map(number)] });
}

export const packagedRpcSurface = {
  async test(_, env) {
    assertRpcSurface(Supervisor, ["invoke", "evict", "runSuite", "runPinnedRetention", "exportXlsx", "exportCount"]);
    const supervisor = env.SUPERVISOR.getByName("rpc-surface");
    equal(await supervisor.exportCount(), 0);
    equal(await supervisor.invoke("rpc", source, "head", []), null);
    await expectReject(supervisor.facets("SheetDocument"), 'does not implement the method "facets"');
    for (const method of ["workbook", "inspect", "trace"]) {
      await expectReject(supervisor.invoke("rpc", source, method, []), `does not implement the method "${method}"`);
    }
    await expectReject(env.XLSX.trace(), 'does not implement the method "trace"');
  },
};

export const packagedAdapterSuite = {
  test: (_, env) => env.SUPERVISOR.getByName("adapter-runner")
    .runSuite(env.SUPERVISOR.getByName("adapter-storage")),
};

export const packagedPinnedRetention = {
  test: (_, env) => env.SUPERVISOR.getByName("pinned-runner")
    .runPinnedRetention(env.SUPERVISOR.getByName("pinned-storage")),
};

export const packagedLostReplyAndXlsx = {
  async test(_, env) {
    const supervisor = env.SUPERVISOR.getByName("sheet-xlsx");
    const scope = "xlsx";
    const wb = (method, ...args) => supervisor.invoke(scope, source, method, args);
    await lostReply(wb, supervisor);

    const { state, revision: { tx, digest } } = await wb("snapshot");
    const cacheKey = await exportCacheKey({ doc: source, tx, digest, format: "xlsx" });
    equal(tx, "2");
    equal(await supervisor.exportCount(), 0);
    equal(await env.EXPORTS.get(cacheKey), null);
    const first = new Uint8Array(await supervisor.exportXlsx(scope, source));
    equal(await supervisor.exportCount(), 1);
    equal([...first.subarray(0, 4)], [80, 75, 3, 4]);
    equal(new Uint8Array(await (await env.EXPORTS.get(cacheKey)).arrayBuffer()).toHex(), first.toHex());

    await supervisor.evict(scope, source);
    const second = await supervisor.exportXlsx(scope, source);
    equal(new Uint8Array(second).toHex(), first.toHex());
    equal(await supervisor.exportCount(), 1);
    equal(await wb("activity"), { sheetCalls: 0, commits: 0, loads: 0, samples: 0, reused: 0, rowsWritten: 0 });

    const imported = await env.XLSX.decode(second, context);
    equal(imported, { snapshot: state, staleFormulaCells: [] });
    const freshDoc = '["tenant","sheet","xlsx-import","incarnation-1"]';
    const fresh = (method, ...args) => supervisor.invoke(scope, freshDoc, method, args);
    equal(await fresh("head"), null);
    await fresh("create", { requestId: "import-create", ctx: imported.snapshot.ctx, names: imported.snapshot.names });
    await fresh("edit", {
      requestId: "import-cells", baseTx: "0", ctx: imported.snapshot.ctx,
      edits: imported.snapshot.cells.filter(cell => cell.input !== null)
        .map(({ sheetId, row, col, input }) => ({ op: "set", sheetId, row, col, input })),
    });
    await supervisor.evict(scope, freshDoc);
    equal((await fresh("snapshot")).state.cells, state.cells);
    equal(await fresh("cells", { ...address(1), height: 1, width: 3 }), { tx: "1", rows: [[3, 6, 9].map(number)] });
  },
};

export const packagedSpillAndCycle = {
  async test(_, env) {
    const supervisor = env.SUPERVISOR.getByName("sheet-dynamic");
    const wb = (method, ...args) => supervisor.invoke("dynamic", source, method, args);
    await wb("create", { requestId: "create", ctx: context });
    await wb("edit", {
      requestId: "dynamic", baseTx: "0", ctx: context, edits: [
        set(1, "=IF(FALSE, A1, 7)"),
        set(2, "3"), set(2, "1", 2), set(2, "3", 3), set(2, "2", 4),
        set(4, "=FILTER(B1:B4,B1:B4>1)"), set(5, "=SORT(D1#)"), set(6, "=UNIQUE(E1#)"),
      ],
    });
    const baseline = await wb("snapshot");
    const blank = ["blank"];
    const rows = [[3, 2, 2], [3, 3, 3], [2, 3, null], [null, null, null]]
      .map(row => row.map(value => value === null ? blank : number(value)));
    equal(baseline.state.spills, [3, 3, 2].map((height, i) => ({ ...address(4 + i), height, width: 1 })));
    for (const restart of [false, true]) {
      if (restart) {
        const before = await supervisor.evict("dynamic", source);
        equal(await wb("snapshot"), baseline);
        if (before === await wb("identity")) throw new Error("Spill recovery used the old Facet");
      }
      equal(await wb("cells", { ...address(4), height: 4, width: 3 }), { tx: "1", rows });
      equal(await wb("cells", { ...address(1), height: 1, width: 1 }), { tx: "1", rows: [[number(7)]] });
      equal(await wb("cycles"), { cycles: [[address(1)]] });
    }
  },
};

export const packagedLatency = {
  async test(_, env) {
    const supervisor = env.SUPERVISOR.getByName("sheet-latency");
    const wb = (method, ...args) => supervisor.invoke("latency", source, method, args);
    await wb("create", { requestId: "create", ctx: context });
    for (const [index, edits] of [[set(1, "2"), set(2, twice), set(3, total)], [set(1, "3")]].entries()) {
      await wb("edit", { requestId: `change-${index}`, baseTx: String(index), edits, ctx: context });
    }
    const baseline = await wb("snapshot");
    const cold = [], warm = [];
    const batch = 10;
    for (let i = 0; i < 35; i++) {
      const previous = await supervisor.evict("latency", source);
      const start = performance.now();
      const reopened = await wb("snapshot");
      const coldMs = performance.now() - start;
      const cached = [];
      const warmStart = performance.now();
      for (let j = 0; j < batch; j++) cached.push(await wb("snapshot"));
      const warmMs = (performance.now() - warmStart) / batch;
      if (await wb("identity") === previous) throw new Error("Timed reopen used the old Facet");
      equal(reopened, baseline);
      for (const read of cached) equal(read, baseline);
      if (i >= 5) {
        cold.push(coldMs);
        warm.push(warmMs);
      }
    }
    const stats = values => {
      values.sort((a, b) => a - b);
      return [0.5, 0.95].map(p => values[Math.ceil(values.length * p) - 1].toFixed(3)).join("/");
    };
    console.log(`sheet Facet snapshot ms p50/p95 (n=${cold.length}): cold ${stats(cold)}, warm ${stats(warm)}`);
  },
};
