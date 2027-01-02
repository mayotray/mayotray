import { canonical, createDurableHost, HostError, MemoryStorage, parseCanonical } from "@mayotray/host";
import type {
  BrainPort, Ctx, Doc, DurableHostOptions, JournalDiff, Kit, Proposal, Revision, Row, StorageAdapter, Tx,
} from "@mayotray/host";

export { run } from "@mayotray/host";

export type CommitFault = "beforeCommit" | "duringCommit" | "afterCommit";
export type HistoryFault = {
  kind: "checkpoint" | "beforeImage" | "revisionDigest" | "gap" | "engine";
  tx: Tx;
};

export interface StorageAdapterFixture {
  storage: StorageAdapter;
  reopen(): StorageAdapter | Promise<StorageAdapter>;
  createBrain(): BrainPort;
  inject(fault: CommitFault): void | Promise<void>;
  corrupt(doc: Doc, fault: HistoryFault): (() => void | Promise<void>) | Promise<() => void | Promise<void>>;
}

export type StorageAdapterFactory = () => StorageAdapterFixture | Promise<StorageAdapterFixture>;

type TestAdapter = Omit<StorageAdapterFixture, "createBrain">;
type TestState = { tx: Tx; cells: unknown };
type TestKit = Kit<TestState, unknown, JournalDiff>;

export interface StorageAdapterKitFixture<
  S extends TestState = TestState, E = unknown, D extends JournalDiff = JournalDiff, N = unknown,
> {
  createPorts(promote: boolean): { kit: Kit<S, E, D, N>; brain: BrainPort; tier: string; build: string };
  a(input: string): E;
  b(input: string): E;
  invalid: E;
  names: N[];
  setupInputs: D["changedInputs"];
  changedInputs: D["changedInputs"];
  recomputedDependents: D["recomputedDependents"];
  cells: S["cells"];
}

type Scenario = { adapter: TestAdapter; domain: StorageAdapterKitFixture };

const engine = "mayotray.sheet/1";
const doc = '["tenant","sheet","source","incarnation-1"]';
const target = '["tenant","sheet","fork","incarnation-1"]';
const testContext = (clockMs = "0"): Ctx => ({ clockMs, seed: "41", timeZone: "UTC", tzVersion: "2026e" });
const a = (input: string) => ({ address: "A1" as const, input });
const b = (input: string) => ({ address: "B1" as const, input });

type Address = "A1" | "B1";
type Edit = { address: Address; input: string };
type Cell = { input: string; value: number };
type State = {
  engine: string; tx: Tx; calcTx: Tx; ctx: Ctx; names: string[];
  cells: Partial<Record<Address, Cell>>;
};
type Change = { address: Address; before: number | null; after: number | null };
type Diff = JournalDiff & {
  changedInputs: Change[]; recomputedDependents: Change[];
  namesBefore: string[]; namesAfter: string[];
};

const addresses = ["A1", "B1"] as const;

function equal(actual: unknown, expected: unknown): void {
  const left = canonical(actual);
  const right = canonical(expected);
  if (left !== right) throw new Error(`Expected ${right}; received ${left}`);
}

function requireValue<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error("Expected a value");
  return value;
}

async function rejects(pending: Promise<unknown>, code: string, details?: unknown): Promise<void> {
  try {
    await pending;
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== code) {
      throw new Error(`Expected ${code}; received ${String(error)}`, { cause: error });
    }
    if (details !== undefined) equal("details" in error ? error.details : null, details);
    return;
  }
  throw new Error(`Expected ${code}; operation succeeded`);
}

function makeKit() {
  function calculate(cells: State["cells"]) {
    if (cells.B1?.input === "=A1*2") cells.B1.value = (cells.A1?.value ?? 0) * 2;
  }

  function step(state: State, ctx: Ctx, cells: State["cells"], names: string[], touched: Address[]) {
    calculate(cells);
    const tx = String(BigInt(state.tx) + 1n);
    const changedInputs: Change[] = [];
    const recomputedDependents: Change[] = [];
    for (const address of addresses) {
      const before = state.cells[address]?.value ?? null;
      const after = cells[address]?.value ?? null;
      if (touched.includes(address)) changedInputs.push({ address, before, after });
      else if (before !== after) recomputedDependents.push({ address, before, after });
    }
    return {
      state: { engine, tx, calcTx: tx, ctx, names, cells },
      diff: { v: 1 as const, baseTx: state.tx, tx, changedInputs, recomputedDependents, namesBefore: state.names, namesAfter: names },
    };
  }

  const kit: Kit<State, Edit, Diff, string> = {
    init({ names, ctx }) {
      return { state: { engine, tx: "0", calcTx: "0", ctx, names, cells: {} } };
    },
    validate({ state }) {
      if (state.engine !== engine) throw new HostError("EngineMismatch");
      const { B1, ...rest } = state.cells;
      if (B1?.input === "=A1*2") equal(B1.value, (rest.A1?.value ?? 0) * 2);
      return { tx: state.tx };
    },
    apply({ state, baseTx, ctx, edits }) {
      equal(state.tx, baseTx);
      const cells = structuredClone(state.cells);
      const touched: Address[] = [];
      for (const [editIndex, { address, input }] of edits.entries()) {
        if (!addresses.includes(address)) throw new HostError("InvalidEdit", { editIndex });
        touched.push(address);
        if (input === "") delete cells[address];
        else if (address === "B1" && input === "=A1*2") cells.B1 = { input, value: 0 };
        else if (/^-?[0-9]+$/.test(input) && Number.isSafeInteger(Number(input))) {
          cells[address] = { input, value: Number(input) || 0 };
        } else throw new HostError("InvalidEdit", { editIndex });
      }
      return step(state, ctx, cells, state.names, touched);
    },
    transition({ state, baseTx, ctx, target: selected }) {
      equal(state.tx, baseTx);
      const touched = addresses.filter(address => state.cells[address]?.input !== selected.cells[address]?.input);
      return step(state, ctx, structuredClone(selected.cells), selected.names, touched);
    },
    fork({ state }) {
      return { state: { ...structuredClone(state), tx: "0" } };
    },
    toRows({ cells, ...meta }) {
      const rows: Row[] = [{ relation: "meta", key: "[]", body: canonical(meta) }];
      for (const address of addresses) {
        if (cells[address]) rows.push({ relation: "cell", key: canonical([address]), body: canonical(cells[address]) });
      }
      return rows;
    },
    fromRows(rows) {
      const meta = parseCanonical(requireValue(rows.find(row => row.relation === "meta")).body) as Omit<State, "cells">;
      const cells: State["cells"] = {};
      for (const { relation, key, body } of rows) {
        if (relation === "cell") {
          const [address] = parseCanonical(key) as [Address];
          cells[address] = parseCanonical(body) as Cell;
        }
      }
      return { ...meta, cells };
    },
  };
  return kit;
}

function defaultDomain(fixture: StorageAdapterFixture): StorageAdapterKitFixture<State, Edit, Diff, string> {
  return {
    createPorts: promote => ({
      kit: makeKit(), brain: fixture.createBrain(), tier: promote ? "tier1_table" : "tier0_calc", build: "fixture-1",
    }),
    a, b, invalid: a("not a number"), names: ["named"],
    setupInputs: [{ address: "A1", before: null, after: 2 }, { address: "B1", before: null, after: 4 }],
    changedInputs: [{ address: "A1", before: 2, after: 3 }],
    recomputedDependents: [{ address: "B1", before: 4, after: 6 }],
    cells: { A1: { input: "3", value: 3 }, B1: { input: "=A1*2", value: 6 } },
  };
}

function open(
  { adapter: fixture, domain }: Scenario,
  storage = fixture.storage,
  options: Partial<Pick<DurableHostOptions<TestState, unknown, JournalDiff>, "doc" | "actor" | "authorize" | "sampleRecordedAtMs">> &
    { promote?: boolean } = {},
) {
  const { promote = false, ...overrides } = options;
  const { kit: source, brain, tier, build } = domain.createPorts(promote);
  const calls = { mutations: 0, validations: 0 };
  const kit: TestKit = {
    init(input) { calls.mutations++; return source.init(input); },
    apply(input) { calls.mutations++; return source.apply(input); },
    transition(input) { calls.mutations++; return source.transition(input); },
    fork(input) { calls.mutations++; return source.fork(input); },
    validate(input) { calls.validations++; return source.validate(input); },
    toRows: state => source.toRows(state),
    fromRows: rows => source.fromRows(rows),
  };
  let sampled = 0;
  const io: { commits: number; loads: number; ranges: number; blockReceipt: boolean;
    blockReceiptOnFailure: boolean; beforeCommit?: (proposal: Proposal) => Promise<void> } = {
    commits: 0, loads: 0, ranges: 0, blockReceipt: false, blockReceiptOnFailure: false,
  };
  const observed: StorageAdapter = {
    head: key => storage.head(key),
    receipt(key, requestId) {
      if (io.blockReceipt) return Promise.reject(new Error("Receipt lookup temporarily unavailable"));
      return storage.receipt(key, requestId);
    },
    load(key, at) {
      io.loads++;
      return storage.load(key, at);
    },
    range(key, after, through) {
      io.ranges++;
      return storage.range(key, after, through);
    },
    async commit(key, proposal) {
      io.commits++;
      await io.beforeCommit?.(proposal);
      try {
        return await storage.commit(key, proposal);
      } catch (error) {
        if (io.blockReceiptOnFailure) io.blockReceipt = true;
        throw error;
      }
    },
  };
  const host = createDurableHost({
    doc, actor: "alice", storage: observed, brain, kit, engine, tier, build,
    authorize: () => true, sampleContext: () => testContext(String(++sampled)), ...overrides,
  });
  return { host, calls, io, contexts: () => sampled };
}

function response(text: string) {
  return (parseCanonical(text) as { ok: true; value: Revision & {
    changes: JournalDiff | null;
    counts: { changedInputs: number; recomputedDependents: number };
    truncated: boolean;
    sourceTx?: Tx;
  } }).value;
}

async function rollbackAndLostReply(scenario: Scenario) {
  const { adapter: fixture, domain } = scenario;
  const { a, b } = domain;
  const first = open(scenario);
  const { host } = first;
  await host.create({ requestId: "create" });
  const setup = await host.apply({ requestId: "setup", baseTx: "0", edits: [a("2"), b("=A1*2")] });
  equal(response(setup).changes?.changedInputs, domain.setupInputs);
  equal(response(setup).changes?.recomputedDependents, []);
  const command = { requestId: "lost", baseTx: "1", edits: [a("3")] };
  const base = await host.read();
  for (const fault of ["beforeCommit", "duringCommit"] as const) {
    await fixture.inject(fault);
    await rejects(host.apply(command), "CommitUnknown", { requestId: command.requestId });
    equal(await fixture.storage.head(doc), base.revision);
    equal(await fixture.storage.receipt(doc, command.requestId), null);
    equal(await fixture.storage.range(doc, "0", "1").then(entries => entries.length), 1);
    equal(await open(scenario).host.read(), base);
  }
  await fixture.inject("afterCommit");
  first.io.blockReceiptOnFailure = true;
  await rejects(host.apply(command), "CommitUnknown", { requestId: command.requestId });
  const exact = requireValue(await fixture.storage.receipt(doc, command.requestId)).result;
  equal((await fixture.storage.head(doc))?.tx, "2");
  equal(response(exact).counts, { changedInputs: 1, recomputedDependents: 1 });
  equal(response(exact).changes?.changedInputs, domain.changedInputs);
  equal(response(exact).changes?.recomputedDependents, domain.recomputedDependents);

  const cold = open(scenario, await fixture.reopen());
  equal(await cold.host.apply(command), exact);
  equal(cold.calls, { mutations: 0, validations: 0 });
  equal(cold.io.commits, 0);
  equal(cold.io.loads, 0);
  equal(cold.contexts(), 0);
  equal((await cold.host.read()).state.cells, domain.cells);
  equal((await cold.host.head()).tx, "2");

  await fixture.inject("afterCommit");
  const confirmed = await cold.host.apply({ requestId: "confirmed", baseTx: "2", edits: [] });
  equal(response(confirmed).tx, "3");
  equal(await cold.host.apply(command), exact);
  equal(response(await cold.host.create({ requestId: "create" })).tx, "0");
  await rejects(cold.host.apply({ ...command, edits: [a("4")] }), "RequestMismatch");
  await rejects(cold.host.apply({ ...command, diffLimit: 0 }), "RequestMismatch");
  await rejects(open(scenario, undefined, { actor: "bob" }).host.apply(command), "RequestMismatch");
  await rejects(open(scenario, undefined, { authorize: () => false }).host.apply(command), "Forbidden");
}

async function concurrentWriters(scenario: Scenario) {
  const { adapter: fixture, domain: { a, invalid } } = scenario;
  const left = open(scenario);
  const right = open(scenario);
  await left.host.create({ requestId: "create" });
  function alignCommits() {
    let arrived = 0;
    const ready = Promise.withResolvers<void>();
    const gate = () => {
      if (++arrived === 2) ready.resolve();
      return ready.promise;
    };
    left.io.beforeCommit = right.io.beforeCommit = gate;
  }
  const command = { requestId: "same", baseTx: "0", edits: [a("2")] };
  alignCommits();
  const sameKey = await Promise.all([left.host.apply(command), right.host.apply(command)]);
  equal(sameKey[0], sameKey[1]);
  equal(sameKey[0], requireValue(await fixture.storage.receipt(doc, command.requestId)).result);
  equal(left.io.commits + right.io.commits, 3);
  equal((await left.host.head()).tx, "1");

  alignCommits();
  const contenders = await Promise.allSettled([
    left.host.apply({ requestId: "left", baseTx: "1", edits: [a("3")] }),
    right.host.apply({ requestId: "right", baseTx: "1", edits: [a("4")] }),
  ]);
  equal(contenders.filter(result => result.status === "fulfilled").length, 1);
  const rejected = requireValue(contenders.find(result => result.status === "rejected"));
  equal(rejected.reason.code, "Conflict");
  equal(rejected.reason.details, { headTx: "2" });
  const winner = contenders[0]?.status === "fulfilled" ? "left" : "right";
  equal(await fixture.storage.receipt(doc, winner === "left" ? "right" : "left"), null);
  delete left.io.beforeCommit;
  delete right.io.beforeCommit;

  const attempt = { requestId: "refused", baseTx: "2", edits: [invalid, a("5")], ctx: testContext() };
  await rejects(left.host.apply(attempt), "InvalidEdit", { editIndex: 0 });
  equal((await left.host.head()).tx, "2");
  equal(await fixture.storage.receipt(doc, attempt.requestId), null);
  equal(response(await left.host.apply({ ...attempt, edits: [a("5")], diffLimit: 0 })).truncated, true);
  equal(response(await left.host.apply({ ...attempt, edits: [a("5")], diffLimit: 0 })).changes, null);
  equal((await left.host.changesSince({ tx: "2" })).changes[0]?.diff.changedInputs.length, 1);
  await rejects(left.host.apply({ ...attempt, edits: [a("5")], diffLimit: 0, ctx: testContext("1") }), "RequestMismatch");
}

async function staleParent(scenario: Scenario) {
  const { adapter: { storage, reopen }, domain: { a } } = scenario;
  const replaced = new MemoryStorage();
  const stale = open(scenario, replaced, { sampleRecordedAtMs: () => "42" });
  const live = open(scenario, storage, { sampleRecordedAtMs: () => "50" });
  await stale.host.create({ requestId: "create" });
  await live.host.create({ requestId: "create" });
  const before = await live.host.read();
  equal(await stale.host.read(), before);
  const oldCommit = requireValue((await replaced.load(doc))?.anchorEntry?.commit);
  const currentCommit = requireValue((await storage.load(doc))?.anchorEntry?.commit);
  if (oldCommit.commitDigest === currentCommit.commitDigest) throw new Error("Expected different parent commits");

  const command = { requestId: "new", baseTx: before.revision.tx, edits: [a("2")] };
  stale.io.beforeCommit = async proposal => {
    equal(proposal.entry.commit?.header.parentCommitDigest, oldCommit.commitDigest);
    equal(await storage.commit(doc, proposal), { kind: "conflict", head: before.revision });
  };
  await stale.host.apply(command);
  equal(await storage.receipt(doc, command.requestId), null);
  const reopened = await reopen();
  const cold = open(scenario, reopened, { sampleRecordedAtMs: () => "51" });
  equal(await cold.host.read(), before);
  const applied = response(await cold.host.apply(command));
  const view = requireValue(await reopened.load(doc));
  const entry = requireValue(view.tail.at(-1) ?? view.anchorEntry);
  equal(entry.commit?.header.parentCommitDigest, currentCommit.commitDigest);
  equal(entry.revision, (await open(scenario, await reopen()).host.read()).revision);
  equal(entry.revision.digest, applied.digest);
}

async function coldHistory(scenario: Scenario) {
  const { adapter: fixture, domain } = scenario;
  const { a, b, names } = domain;
  let writer = open(scenario);
  const { kit: replayKit } = domain.createPorts(false);
  let replay = replayKit.init({ names, ctx: testContext() }).state;
  await writer.host.create({ requestId: "create", names, ctx: testContext() });
  for (let i = 0; i <= 65; i++) {
    const tx = String(i);
    if (i) {
      const baseTx = String(i - 1);
      const edits = [a(String(i + 100)), a(String(i)), b("=A1*2")];
      const saved = response(await writer.host.apply({ requestId: `write-${i}`, baseTx, edits, ctx: testContext(tx) }));
      const entry = requireValue((await fixture.storage.range(doc, baseTx, tx))[0]);
      const operation = parseCanonical(entry.operation) as { op: string; edits: unknown[] };
      equal(operation, { op: "apply", edits });
      const ctx = parseCanonical(entry.context) as Ctx;
      equal(ctx, testContext(tx));
      const executed = replayKit.apply({ state: replay, baseTx, edits: operation.edits, ctx });
      equal(saved.changes, executed.diff);
      equal(entry.diff, canonical(executed.diff));
      equal(entry.revision.digest, saved.digest);
      replay = executed.state;
    }
    const cold = open(scenario, await fixture.reopen(), { promote: i === 65 });
    const current = await cold.host.read();
    equal(current.revision.tx, tx);
    equal(current.state, replay);
    equal(cold.calls, { mutations: 0, validations: 1 });
    equal(cold.io.commits, 0);
    equal((await fixture.storage.load(doc, tx))?.checkpoint.revision.tx, i < 64 ? "0" : "64");
    writer = cold;
  }

  const restoreCheckpoint = await fixture.corrupt(doc, { kind: "checkpoint", tx: "64" });
  equal((await open(scenario, await fixture.reopen()).host.read()).state, replay);
  for (const kind of ["beforeImage", "revisionDigest", "gap"] as const) {
    const restore = await fixture.corrupt(doc, { kind, tx: kind === "gap" ? "32" : "65" });
    await rejects(open(scenario, await fixture.reopen()).host.read(), "CorruptHistory");
    await restore();
  }
  await restoreCheckpoint();
  await fixture.corrupt(doc, { kind: "engine", tx: "65" });
  await rejects(open(scenario, await fixture.reopen()).host.read(), "EngineMismatch");
}

async function readsAndTransitions(scenario: Scenario) {
  const { adapter: fixture, domain: { a, b, recomputedDependents } } = scenario;
  const { host, io } = open(scenario);
  await host.create({ requestId: "create" });
  await host.apply({ requestId: "one", baseTx: "0", edits: [a("2"), b("=A1*2")] });
  const earlier = await host.read();
  await host.apply({ requestId: "two", baseTx: "1", edits: [a("3")] });
  const later = await host.read();
  equal(await host.read({ at: "1" }), earlier);
  const reads = { loads: io.loads, ranges: io.ranges };
  equal(await host.changesSince({ tx: "2" }), { tx: "2", changes: [] });
  await rejects(host.changesSince({ tx: "3" }), "InvalidRequest");
  equal({ loads: io.loads, ranges: io.ranges }, reads);
  const changes = await host.changesSince({ tx: "0" });
  equal(changes.changes.map(change => change.tx), ["1", "2"]);
  equal(changes.changes[1]?.diff.recomputedDependents, recomputedDependents);

  const largeHead: StorageAdapter = {
    head: async () => ({ ...later.revision, tx: "1001" }),
    load: async () => { throw new Error("Must not load an unavailable changes window"); },
    range: async () => { throw new Error("Must not request an unavailable changes window"); },
    receipt: async () => null,
    commit: async () => { throw new Error("Unexpected write"); },
  };
  await rejects(open(scenario, largeHead).host.changesSince({ tx: "0" }), "ChangesUnavailable", { headTx: "1001", reason: "gap" });

  const reverted = await host.revertTo({ requestId: "revert", baseTx: "2", tx: "1" });
  equal(response(reverted).tx, "3");
  const undone = await host.undo({ requestId: "undo", baseTx: "3" });
  equal(response(undone).tx, "4");
  equal((await host.read()).state.cells, later.state.cells);
  equal(await host.read({ at: "1" }), earlier);
  equal(await host.revertTo({ requestId: "revert", baseTx: "2", tx: "1" }), reverted);
  equal(await host.undo({ requestId: "undo", baseTx: "3" }), undone);
  equal((await fixture.storage.range(doc, "2", "4")).map(entry => parseCanonical(entry.operation)), [
    { op: "transition", target: earlier.revision }, { op: "transition", target: later.revision },
  ]);

  const beforeFork = await host.head();
  const fork = { requestId: "copy", at: "1", target };
  const auth: Doc[] = [];
  const denied = open(scenario, undefined, { authorize: ({ doc: key }) => (auth.push(key), key !== target) });
  await rejects(denied.host.fork(fork), "Forbidden");
  equal(auth, [doc, target]);
  equal(await fixture.storage.head(target), null);
  const forkReceipt = await host.fork(fork);
  equal(response(forkReceipt).tx, "0");
  equal(response(forkReceipt).sourceTx, "1");
  equal(await host.head(), beforeFork);
  equal(await fixture.storage.receipt(doc, fork.requestId), null);
  equal(await fixture.storage.receipt(target, "one"), null);
  const forked = open(scenario, await fixture.reopen(), { doc: target }).host;
  equal((await forked.read()).state, { ...earlier.state, tx: "0" });
  await forked.apply({ requestId: "local", baseTx: "0", edits: [a("5")] });
  const source = open(scenario).host;
  equal(await source.fork(fork), forkReceipt);
  await rejects(source.fork({ ...fork, at: "2" }), "RequestMismatch");
  await rejects(source.fork({ ...fork, requestId: "collision" }), "Conflict", { headTx: "1" });
  equal(await source.head(), beforeFork);
}

async function recordedTime(scenario: Scenario) {
  const { storage } = scenario.adapter;
  const { a } = scenario.domain;
  const times = ["9", "10", "12", "11", "18446744073709551614"];
  const writer = open(scenario, storage, { sampleRecordedAtMs: () => requireValue(times.shift()) }).host;
  await writer.create({ requestId: "create" });
  for (let tx = 1; tx <= 4; tx++) {
    await writer.apply({ requestId: `change-${tx}`, baseTx: String(tx - 1), edits: [a(String(tx))] });
  }
  const reopened = await scenario.adapter.reopen();
  const { kit, brain, tier, build } = scenario.domain.createPorts(false);
  let loads = 0;
  const reader = () => createDurableHost({
    doc, actor: "alice", kit, brain, engine, tier, build, authorize: () => true, sampleContext: testContext,
    storage: {
      head: key => reopened.head(key),
      receipt: (key, id) => reopened.receipt(key, id),
      commit: (key, proposal) => reopened.commit(key, proposal),
      range: (key, after, through, include) => reopened.range(key, after, through, include),
      load: (key, at) => { loads++; return reopened.load(key, at); },
      ...(reopened.floor && { floor: reopened.floor.bind(reopened) }),
      ...(reopened.timeWindow && { timeWindow: reopened.timeWindow.bind(reopened) }),
    },
  });
  equal(await reader().readAtTime("8"), null);
  if (reopened.timeWindow) equal(loads, 0);
  const cases = [
    ["9", "0", "9"], ["10", "1", "10"], ["11", "1", "10"], ["12", "3", "12"],
    ["18446744073709551613", "3", "12"], ["18446744073709551614", "4", "18446744073709551614"],
    ["18446744073709551615", "4", "18446744073709551614"],
  ] as const;
  for (const [cutoff, tx, time] of cases) {
    loads = 0;
    const actual = await reader().readAtTime(cutoff);
    if (reopened.timeWindow) equal(loads, 1);
    equal(actual, { ...await writer.read({ at: tx }), recordedAtMs: time });
  }
  if (reopened.compact && reopened.timeWindow) {
    const { revision, state } = await writer.read({ at: "3" });
    const view = requireValue(await reopened.load(doc, "3"));
    const entry = requireValue(view.tail.at(-1) ?? view.anchorEntry);
    await reopened.compact(doc, "0", { revision, rows: kit.toRows(state), header: { revision, base: entry.base } },
      requireValue(entry.commit).commitDigest);
    await rejects(reader().readAtTime("11"), "BelowFloor", { floor: "3" });
    equal(await reader().readAtTime("12"), { revision, state, recordedAtMs: "12" });
    equal(await reader().readAtTime("19"), { revision, state, recordedAtMs: "12" });
  }
}

export function runStorageAdapterSuite<S extends TestState, E, D extends JournalDiff, N>(
  createAdapterFactory: () => TestAdapter | Promise<TestAdapter>,
  domain: StorageAdapterKitFixture<S, E, D, N>,
): Promise<void>;
export function runStorageAdapterSuite(createAdapterFactory: StorageAdapterFactory): Promise<void>;
export async function runStorageAdapterSuite(
  createAdapterFactory: () => TestAdapter | Promise<TestAdapter>,
  domain?: StorageAdapterKitFixture,
): Promise<void> {
  for (const [name, scenario] of [
    ["rollback, lost reply and exact cold retry", rollbackAndLostReply],
    ["concurrent writers and refusal atomicity", concurrentWriters],
    ["same-revision replacement refuses stale commit ancestry", staleParent],
    ["cold replay and verified checkpoint fallback", coldHistory],
    ["changes, historical reads, transitions and forks", readsAndTransitions],
    ["recording time lookup and retained bounds", recordedTime],
  ] as const) {
    try {
      const adapter = await createAdapterFactory();
      await scenario({ adapter, domain: domain ?? defaultDomain(adapter as StorageAdapterFixture) });
    } catch (error) {
      throw new Error(`Storage adapter conformance: ${name}`, { cause: error });
    }
  }
}
