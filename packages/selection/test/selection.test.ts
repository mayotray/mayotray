import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { canonical, type OperationAuthorization, type CommitPin, type Revision } from "@mayotray/host";
import { createSqliteStore, type SqliteStore } from "@mayotray/host/sqlite";
import { describe, expect, it } from "vitest";
import { digest } from "../src/history.js";
import {
  createMemorySelectionLog, createSelections,
  type SelectionKey, type SelectionLog, type SelectionOptions, type SelectionRule,
} from "../src/index.js";
import { createSqliteSelectionLog } from "../src/sqlite.js";

const wasm = loadBrainWasm();
const brain = () => createBrain({ wasm });
const source = (tx = "0"): Revision => ({ engine: "source/1", tx, digest: "a".repeat(64) });
const pinned = (doc = "source", commit = "b"): CommitPin => ({
  doc, tx: "0", engine: "source/1", stateDigest: "a".repeat(64), commitDigest: commit.repeat(64), buildDigest: "c".repeat(64),
});
const rule = (name = "amounts", doc = "source", filter = "large"): SelectionRule<string> => ({
  doc, name, inputs: ["low", "high", "very high"], block: { runtime: "threshold/1", source: filter },
});
const key = ({ doc, name }: SelectionKey = rule()) => ({ doc, name });
const defaults = { actor: "analyst", authorize: () => true, head: () => source(), resolve: () => [false, true, true] };

function fixture(sqlite: boolean) {
  const directory = sqlite ? mkdtempSync(join(tmpdir(), "mayotray-selection-")) : undefined;
  const stores = new Set<SqliteStore>();
  const shared = createMemorySelectionLog<string>();
  return {
    log() {
      if (!directory) return { log: shared, close() {} };
      const store = createSqliteStore({ path: join(directory, "selections.sqlite") });
      stores.add(store);
      return {
        log: createSqliteSelectionLog<string>(store),
        close() {
          store.close();
          stores.delete(store);
        },
      };
    },
    [Symbol.dispose]() {
      for (const store of stores) store.close();
      if (directory) rmSync(directory, { recursive: true, force: true });
    },
  };
}

const make = (options: Partial<SelectionOptions<string>> = {}) => createSelections<string>({
  ...defaults, brain: brain(), ...options,
});

describe.each(["memory", "sqlite"])("%s selection log", backend => {
  const setup = () => fixture(backend === "sqlite");

  it("preserves ordered membership, source and definition pins across failure, refresh and reopen", async () => {
    using storage = setup();
    const firstPort = storage.log();
    let current = source();
    let unavailable = false;
    let next: readonly boolean[] = [false, true, true];
    const live = make({ log: firstPort.log, head: () => current, resolve: () => unavailable ? null : next });
    const defined = await live.define(rule(), null);
    expect(defined.revision).toMatchObject({ tx: "0", engine: "mayotray.selection/1" });
    expect(defined.base).toBeNull();
    expect(defined.result?.refs).toEqual(["high", "very high"]);
    expect(live.epoch()).toBe("1");
    expect(await live.refresh(key())).toEqual(defined);
    expect(live.epoch()).toBe("1");

    current = source("1");
    unavailable = true;
    const failed = await live.define(rule("amounts", "source", "higher"), "0");
    expect(failed).toMatchObject({ base: defined.revision, definitionTx: "1", failure: "RuntimeUnavailable", input: current });
    expect(failed.result).toEqual(defined.result);
    expect(await live.reconcile(true)).toMatchObject({ staleSelections: [key()], epoch: "2" });
    unavailable = false;
    next = [true, , true] as boolean[];
    const invalid = await live.refresh(key());
    expect(invalid.failure).toBe("EvaluationFailed");
    expect(invalid.result).toEqual(defined.result);
    next = [false, false, false];
    const empty = await live.refresh(key());
    expect(empty.result).toEqual({ tx: "3", definitionTx: "1", input: source("1"), refs: [] });
    firstPort.close();

    const reopened = make({
      log: storage.log().log,
      head: () => { throw new Error("No running source"); },
      resolve: () => { throw new Error("No resolver"); },
    });
    expect(await reopened.read(key())).toEqual(empty);
    expect(await reopened.read(key(), "0")).toEqual(defined);
    expect(await reopened.read(key(), "1")).toEqual(failed);
    expect(reopened.epoch()).toBe("4");
  });

  it("rejects a missing actual predecessor, a validly rehashed false base and a forged genesis", async () => {
    using storage = setup();
    const log = storage.log().log;
    const initial = make({ log });
    await initial.define(rule(), null);
    await initial.define(rule("amounts", "source", "middle"), "0");
    const latest = await initial.define(rule("amounts", "source", "upper"), "1");

    const broken = make({
      log: { ...log, get: (id, at) => at === "1" ? undefined : log.get(id, at) },
    });
    await expect(broken.read(key())).rejects.toMatchObject({ code: "CorruptCoordinator" });

    const id = canonical(["analyst", "source", "amounts"]);
    const { revision, ...body } = latest;
    body.base!.digest = "f".repeat(64);
    revision.digest = await digest({ id, body });
    const forged = make({
      log: { ...log, get: (scope, at) => at === "2" ? { revision, ...body } : log.get(scope, at) },
    });
    await expect(forged.read(key(), "2")).rejects.toMatchObject({ code: "CorruptCoordinator" });

    const { revision: start, ...genesis } = (await initial.read(key(), "0"));
    genesis.base = { ...start };
    start.digest = await digest({ id, body: genesis });
    const invalidAnchor = make({
      log: { ...log, get: (scope, at) => at === "0" ? { revision: start, ...genesis } : log.get(scope, at) },
    });
    await expect(invalidAnchor.read(key())).rejects.toMatchObject({ code: "CorruptCoordinator" });
    await expect(invalidAnchor.read(key(), "0")).rejects.toMatchObject({ code: "CorruptCoordinator" });
  });

  it("serializes public writes under exclusive and permits already-locked reconciliation", async () => {
    using storage = setup();
    const log = storage.log().log;
    let tx = "0", depth = 0, locks = 0;
    async function exclusive<T>(run: () => Promise<T>): Promise<T> {
      expect(depth).toBe(0);
      depth++;
      locks++;
      try {
        return await run();
      } finally {
        depth--;
      }
    }
    const selections = make({
      log, exclusive, head: () => source(tx),
      resolve() {
        expect(depth).toBe(1);
        return [false, true, false];
      },
    });
    await selections.define(rule(), null);
    tx = "1";
    expect(await selections.reconcile(false)).toMatchObject({ staleSelections: [key()], epoch: "1" });
    expect(locks).toBe(1);
    expect(await selections.reconcile(true)).toEqual({ staleSelections: [], withheld: 0, consistent: true, epoch: "2" });
    tx = "2";
    expect(await exclusive(() => selections.reconcileLocked(true))).toMatchObject({ staleSelections: [], epoch: "3" });
    expect(locks).toBe(3);
    expect((await selections.read(key())).input.tx).toBe("2");
  });

  it("enforces CAS on concurrent create and edit and evaluates an atomic source guard before append", async () => {
    using storage = setup();
    const first = storage.log().log;
    const second = storage.log().log;
    const resolved: (() => void)[] = [];
    const resolve = async () => {
      await new Promise<void>(done => {
        resolved.push(done);
        if (resolved.length === 2) resolved.splice(0).forEach(release => release());
      });
      return [true, false, false];
    };
    const a = make({ log: first, resolve });
    const b = make({ log: second, resolve });
    for (const expected of [null, "0"]) {
      const suffix = expected === null ? "create" : "edit";
      const attempts = await Promise.allSettled([
        a.define(rule("amounts", "source", `left-${suffix}`), expected),
        b.define(rule("amounts", "source", `right-${suffix}`), expected),
      ]);
      expect(attempts.filter(attempt => attempt.status === "fulfilled")).toHaveLength(1);
      expect(attempts.find(attempt => attempt.status === "rejected")).toMatchObject({
        reason: { code: "SelectionConflict" },
      });
    }
    expect(first.epoch()).toBe("2");
    let tx = "2";
    const log: SelectionLog<string> = {
      ...first,
      append(...args) {
        tx = "3";
        first.append(...args);
      },
    };
    const guarded = make({ log, head: () => source(tx), guardInput: (_, pin) => pin.tx === tx });
    await expect(guarded.define(rule("guarded"), null)).rejects.toMatchObject({ code: "SelectionConflict" });
    expect(second.epoch()).toBe("2");
    await expect(guarded.read(key(rule("guarded")))).rejects.toMatchObject({ code: "UnknownSelection" });
  });

  it("keeps post-commit synchronous and asynchronous observers from rejecting writes or refresh", async () => {
    using storage = setup();
    const log = storage.log().log;
    let tx = "0";
    const seen: string[] = [];
    const selections = make({
      log, head: () => source(tx),
      onChange(event) {
        seen.push(`${log.epoch()}:${event.revision.tx}`);
        if (event.revision.tx === "0") throw new Error("sync observer");
        event.revision.tx = "999";
        return Promise.reject(new Error("async observer"));
      },
    });
    expect((await selections.define(rule(), null)).revision.tx).toBe("0");
    tx = "1";
    expect(await selections.reconcile(true)).toMatchObject({ staleSelections: [], consistent: true, epoch: "2" });
    expect((await selections.read(key())).revision.tx).toBe("1");
    expect(seen).toEqual(["1:0", "2:1"]);
  });

  it("counts denied and missing pins without naming them, ignores other actors, and checks full supplied pins", async () => {
    using storage = setup();
    const log = storage.log().log;
    const writer = make({ log, head: doc => pinned(doc) });
    for (const selection of [rule("Z"), rule("B"), rule("A"), rule("private"), rule("unscoped", "other")]) {
      await writer.define(selection, null);
    }
    await make({ log, actor: "outsider" }).define(rule("another actor"), null);
    const access: string[] = [];
    const reader = make({
      log, head: () => { throw new Error("Never sample head during inspect"); },
      authorizeOperation: request => {
        access.push(request.doc);
        return request.resources[0]?.key !== canonical("private");
      },
    });
    const report = await reader.inspect(new Map([["source", pinned("source", "d")]]));
    expect(report).toEqual({
      staleSelections: ["A", "B", "Z"].map(name => key(rule(name))), withheld: 2, consistent: true, epoch: "6",
    });
    expect(access).not.toContain("other");
    expect((await reader.inspect(new Map([["source", pinned()]]))).staleSelections).toEqual([]);
    await expect(reader.read(key(rule("private")))).rejects.toMatchObject({ code: "Forbidden" });
    expect((await reader.read(key(rule("A")))).inputPin).toEqual(pinned());
  });

  it("captures one whole catalog and rejects a mixed [B] to [A,B] to [A] inspection", async () => {
    using storage = setup();
    let bSucceeds = false;
    const writer = make({
      log: storage.log().log, head: () => pinned(),
      resolve: item => item.block.source === "broken" || (item.name === "B" && !bSucceeds) ? null : [true, false, false],
    });
    await writer.define(rule("A"), null);
    await writer.define(rule("B"), null);
    const readB = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let pause = true;
    const reader = make({
      log: storage.log().log,
      authorizeOperation: async ({ resources }) => {
        if (pause && resources[0]?.key === canonical("B")) {
          pause = false;
          readB.resolve();
          await release.promise;
        }
        return true;
      },
    });
    const pins = new Map([["source", pinned()]]);
    const inspect = reader.inspect(pins);
    await readB.promise;
    await writer.define(rule("A", "source", "broken"), "0");
    bSucceeds = true;
    await writer.refresh(key(rule("B")));
    pins.set("source", pinned("source", "f"));
    release.resolve();
    expect(await inspect).toEqual({ staleSelections: [key(rule("B"))], withheld: 0, consistent: false, epoch: "2" });
    expect(reader.epoch()).toBe("4");
    expect(await reader.inspect(new Map([["source", pinned()]]))).toEqual({
      staleSelections: [key(rule("A"))], withheld: 0, consistent: true, epoch: "4",
    });
  });

  it("binds class authorization and requires both hooks, with trusted attribution and commit checks", async () => {
    using storage = setup();
    class Options implements SelectionOptions<string> {
      actor = "analyst";
      brain = brain();
      log = storage.log().log;
      self = this;
      denyWrite = true;
      allowCommit = true;
      checks: OperationAuthorization[] = [];
      authorizationContext = { origin: "tray" as const, onBehalfOf: "reviewer" };
      authorize({ action }: { action: string }) {
        expect(this).toBe(this.self);
        return action !== "apply" || !this.denyWrite;
      }
      authorizeOperation(request: OperationAuthorization) {
        expect(this).toBe(this.self);
        this.checks.push(request);
        return request.phase !== "commit" || this.allowCommit;
      }
      head() { return source(); }
      resolve() { return [true, true, false]; }
    }
    const options = new Options();
    const selections = createSelections(options);
    await expect(selections.define(rule(), null)).rejects.toMatchObject({ code: "Forbidden" });
    expect(options.checks.every(check => check.action === "read")).toBe(true);
    options.denyWrite = false;
    options.allowCommit = false;
    await expect(selections.define(rule(), null, { tool: { name: "select", mode: "mutate" } }))
      .rejects.toMatchObject({ code: "Forbidden" });
    expect(options.checks.at(-1)).toMatchObject({
      phase: "commit", engine: "mayotray.selection/1", effects: ["write"], editOps: ["define"], origin: "tray",
      onBehalfOf: "reviewer", tool: { name: "select", mode: "mutate" }, scope: { kind: "listed", complete: true },
      resources: [{ doc: "source", namespace: "mayotray.selection", key: canonical("amounts") }],
    });
    expect(selections.epoch()).toBe("0");
    options.allowCommit = true;
    await expect(selections.define(rule(), null, { tool: { name: "review", mode: "inspect" } }))
      .rejects.toMatchObject({ code: "Forbidden" });
    await selections.define(rule(), null);
    expect(selections.epoch()).toBe("1");
  });
});
