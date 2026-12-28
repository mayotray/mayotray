import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  canonical, compileBuild, createDurableHost, createWasmBrainPort, HostError, MemoryStorage,
  type BaseDiff, type CommitPin, type Proposal, type SealedSlice, type SliceArchive,
} from "@mayotray/host";
import { createDurableInventory } from "@mayotray/inventory";
import { loadInventoryWasm } from "@mayotray/inventory/node";
import { createDurableLedger } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { createSheetKit } from "@mayotray/sheet";
import { createDurableWorkflow } from "@mayotray/workflow";
import { loadWorkflowWasm } from "@mayotray/workflow/node";

const ctx = { clockMs: "0", seed: "7", timeZone: "UTC", tzVersion: "2026e" };
const sheetBytes = readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm")));
const brain = createWasmBrainPort(compileBuild(readFileSync(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm")))));
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const store = (doc: string, storage: MemoryStorage) => ({
  doc, storage, brain, actor: "operator", requireBuild: true, sampleContext: () => ctx, authorize: () => true,
});

type Target<S, E> = Pick<ReturnType<typeof createDurableHost<S, E, BaseDiff, never>>,
  "create" | "apply" | "branchAt" | "head" | "pin" | "read" | "slice" | "seal" | "compact" | "reexecute">;
type Write = { op: "write"; base: number; writer: number };
type Action = Write | { op: "fork" | "compact" | "stale" | "retry" | "mismatch"; base: number };
type Win = { write: Write; receipt: string };
type State = { wins: Win[]; pins: CommitPin[]; rejected: string[]; round: Action[]; step: number };
const id = ({ base, writer }: Write) => `w${writer}-${base}`;

class AuditedStorage extends MemoryStorage {
  readonly decisions = new Set<string>();
  override async commit(doc: string, proposal: Proposal) {
    const decision = await super.commit(doc, proposal);
    this.decisions.add(decision.kind);
    return decision;
  }
}

function suite<S, E>(doc: string, bytes: Uint8Array<ArrayBuffer>,
  open: (wasm: WebAssembly.Module, config: ReturnType<typeof store>) => Target<S, E>,
  edit: (key: string, writer: number) => E) {
  const wasm = compileBuild(bytes);
  const digest = hash(bytes);
  const command = (write: Write) => ({
    requestId: id(write), baseTx: String(write.base), edits: [edit(id(write), write.writer)],
  });
  async function start() {
    const storage = new AuditedStorage();
    const client = () => open(wasm, store(doc, storage));
    const records = new Map<string, SealedSlice<S>>();
    const archive: SliceArchive<S> = {
      async put(key, value) { records.set(key, value); },
      async get(key) { return records.get(key) ?? null; },
    };
    await client().create({ requestId: "genesis" });
    async function act(action: Action, previous?: Write) {
      const live = client();
      const { op, base } = action;
      try {
        if (op === "write") return await live.apply(command(action));
        if (op === "stale" || op === "retry" || op === "mismatch") {
          const request = command(previous!);
          if (op === "stale") request.requestId = "stale";
          if (op === "mismatch") request.edits = [edit("changed", 3)];
          return await live.apply(request);
        }
        if (op === "fork") {
          const before = await live.head();
          const { revision } = await live.read({ at: String(base) });
          const branch = await live.branchAt(revision);
          const next = await branch.withEdits({ edits: [edit("fork-a", 4)], ctx });
          expect(next.anchor, "fork-anchor").toEqual(revision);
          expect(next.revision.tx, "fork-step").toEqual(String(base + 1));
          const after = await live.head();
          if (before.tx === after.tx) expect(after, "fork-live-head-isolated").toEqual(before);
          const further = await next.withEdits({ edits: [edit("fork-b", 5)], ctx });
          expect(further.anchor, "fork-anchor-retained").toEqual(revision);
          expect(further.revision.tx, "fork-second-step").toEqual(String(base + 2));
          const afterFurther = await live.head();
          if (before.tx === afterFurther.tx) expect(afterFurther, "fork-live-head-isolated-after-second").toEqual(before);
          return "forked";
        }
        const seal = await live.seal(String(base), archive);
        const end = await live.compact(String(base), archive);
        expect(end, "seal-pin").toEqual(seal.end);
        const { builds, slice } = records.get(seal.key)!;
        const detached = open(compileBuild(builds[digest]!), store(doc, new MemoryStorage()));
        const replay = await detached.reexecute(slice, { start: seal.start, end });
        expect(replay.grade, "archive-grade").toEqual("re-execute");
        expect(hash(canonical(replay.state)), "archive-state").toEqual(end.stateDigest);
        return "compacted";
      } catch (error) {
        if (error instanceof HostError) return error.code;
        throw error;
      }
    }
    async function observe() {
      const cold = open(wasm, store(doc, MemoryStorage.importBytes(storage.exportBytes())));
      const floor = await storage.floor(doc);
      const pin = await cold.pin();
      const { state } = await cold.read();
      const slice = await cold.slice(floor, pin.tx, pin);
      const start = await cold.pin(floor);
      const detached = open(wasm, store(doc, new MemoryStorage()));
      const replay = await detached.reexecute(slice, { start, end: pin });
      expect(canonical(replay.state), "cold-replay").toEqual(canonical(state));
      expect(hash(canonical(state)), "cold-digest").toEqual(pin.stateDigest);
      if (floor !== "0") {
        const code = await cold.read({ at: String(Number(floor) - 1) }).then(() => "read", e => e.code);
        expect(code, "below-floor").toEqual("BelowFloor");
      }
      const commits = [slice.anchor.commit, ...slice.tail.map(e => e.commit)];
      return { pin, floor: Number(floor), commits, decisions: [...storage.decisions] };
    }
    return { act, observe };
  }
  type App = Awaited<ReturnType<typeof start>>;
  type Sent = Action & { previous?: Write };
  const db = host<App, Sent, string, Awaited<ReturnType<App["observe"]>>>({
    open: start,
    async act(app, action, { bug }) {
      const result = await app.act(action, action.previous);
      return bug === "retry-drift" && action.op === "retry" ? result + "\n" : result;
    },
    observe: app => app.observe(),
  });
  return test<Action, State, { db: typeof db }>({
    id: `cas-${doc}`, maxSteps: 10, concurrency: 3, hosts: { db }, bug: "retry-drift",
    cover: { conflict: 0, duplicate: 0, compacted: 0, fork: 0, retry: 0, stale: 0, mismatch: 0 },
    state: () => ({ wins: [], pins: [], round: [], rejected: [], step: 0 }),
    choices({ snapshots: { db: { pin, floor } } }): Choice<Action>[] {
      const base = Number(pin.tx);
      const options: Choice<Action>[] = [
        choice({ op: "write", base, writer: 1 }, 3), choice({ op: "write", base, writer: 2 }, 3),
        choice({ op: "fork", base }),
      ];
      if (base > floor) options.push(choice({ op: "compact", base: Math.ceil((base + floor) / 2) }, 2));
      if (base > 0) options.push(choice({ op: "stale", base: 0 }), choice({ op: "mismatch", base: 0 }),
        choice({ op: "retry", base: 0 }), choice({ op: "retry", base: base - 1 }));
      return options;
    },
    act(w, action) {
      const { state, step, snapshots: { db: { pin } } } = w;
      if (state.step !== step) {
        state.step = step;
        state.round = [];
        state.rejected = [];
        state.pins[Number(pin.tx)] = pin;
      }
      state.round.push(action);
      const previous = state.wins[action.base]?.write;
      w.hosts.db.send(previous ? { ...action, previous } : action);
    },
    reply({ state }, { action }, reply) {
      const { op, base } = action;
      if (op === "write") {
        if (reply === "Conflict") {
          state.rejected.push(id(action));
          return;
        }
        assert(typeof reply === "string" && reply.startsWith("{"), "write-receipt", String(reply));
        const win = state.wins[base];
        if (win) {
          expect(id(action), "single-winner").toEqual(id(win.write));
          expect(reply, "duplicate-bytes").toEqual(win.receipt);
        } else state.wins.push({ write: action, receipt: reply });
      } else if (op === "retry") expect(reply, "retry-bytes").toEqual(state.wins[base]!.receipt);
      else if (op === "stale") expect(reply, "stale-base").toEqual("Conflict");
      else if (op === "mismatch") expect(reply, "reused-id").toEqual("RequestMismatch");
      else if (op === "fork") expect(reply, "forked").toEqual("forked");
      else assert(["compacted", "Conflict", "BelowFloor", "InvalidRequest"].includes(String(reply)), "compaction", String(reply));
    },
    check({ state, snapshots: { db: { pin, floor, commits, decisions } }, collect }) {
      expect(WebAssembly.Module.imports(wasm).length, "zero-imports").toEqual(0);
      const head = Number(pin.tx);
      expect(head, "no-lost-writes").toEqual(state.wins.length);
      for (const action of state.round) {
        collect(action.op);
        if (action.op === "compact") expect(floor, "compactor-progress").toEqual(action.base);
        if (action.op === "write") {
          expect(head, "writer-progress").toEqual(action.base + 1);
          assert(!state.rejected.includes(id(state.wins[action.base]!.write)), "duplicate-must-succeed");
        }
      }
      for (const decision of decisions) collect(decision);
      if (floor > 0) collect("compacted");
      expect(commits.length, "retained-count").toEqual(head - floor + 1);
      for (const [i, { header, commitDigest }] of commits.entries()) {
        const tx = floor + i;
        expect(header.tx, "contiguous-tx").toEqual(String(tx));
        expect(header.buildDigest, "compiled-bytes").toEqual(digest);
        expect(hash(canonical(header)), "sha256").toEqual(commitDigest);
        expect(header.parentCommitDigest, "chain").toEqual(state.pins[tx - 1]?.commitDigest ?? null);
        const prior = state.pins[tx];
        if (prior) expect(commitDigest, "immutable-history").toEqual(prior.commitDigest);
        if (tx > 0) {
          const { write, receipt } = state.wins[tx - 1]!;
          expect(JSON.parse(receipt).value, "winning-state").toMatch({ tx: header.tx, digest: header.stateDigest });
          expect(header.opDigest, "winning-edits").toEqual(hash(canonical({ op: "apply", edits: command(write).edits })));
        }
      }
      expect(commits.at(-1)!.commitDigest, "pinned-head").toEqual(pin.commitDigest);
    },
  });
}

export const sheet = suite("sheet", sheetBytes, (module, config) => {
  const kit = createSheetKit(module);
  const { engine, tier } = kit.info();
  return createDurableHost({ ...config, kit, engine, tier, build: "stress" });
}, (_, writer) => ({ op: "set", sheetId: 1, row: 1, col: 1, input: String(writer) } as const));

export const ledger = suite("ledger", loadLedgerWasm(), (wasm, store) => createDurableLedger({ wasm, store }),
  id => ({ op: "createAccount", id, kind: "asset", currency: "USD" } as const));

export const inventory = suite("inventory", loadInventoryWasm(), (wasm, store) => createDurableInventory({ wasm, store }),
  id => ({ action: "receive", id, sku: "bolt", location: "bin", currency: "USD", quantity: "2", unitCost: "3" } as const));

export const workflow = suite("workflow", loadWorkflowWasm(), (wasm, store) => createDurableWorkflow({
  wasm, store, blueprint: {
    id: "order", states: [{ id: "open", kind: "initial" }, { id: "paid", kind: "terminal" }],
    transitions: [{ id: "pay", from: "open", to: "paid" }],
  },
}), id => ({ op: "start", id, atUtc: 0, requester: "buyer" } as const));
