import { loadBrainWasm } from "@mayotray/brain/node";
import { compileBuild, createDurableHost, createWasmBrainPort, MemoryStorage, parseCanonical } from "@mayotray/host";
import { createDurableLedger } from "@mayotray/ledger";
import type { DurableKitOptions, Edit, MutationDiff, Snapshot } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { expect, it } from "vitest";
import { projectPatch } from "../src/rows.js";
import { account, ctx, day, line, post, received, reverse, returned } from "./fixtures.js";

const wasm = compileBuild(loadLedgerWasm());
const brain = createWasmBrainPort(loadBrainWasm());
const doc = "ledger/projection";
const options = (storage: MemoryStorage): DurableKitOptions => ({
  doc, storage, brain, build: "ledger-projection", requireBuild: true, actor: "bookkeeper",
  authorize: () => true, sampleContext: () => ctx, sampleRecordedAtMs: () => "1",
});

it("matches full Host projection bytes for all Ledger edits, checkpoints, and forks", async () => {
  const sparseStorage = new MemoryStorage();
  const fullStorage = new MemoryStorage();
  const sparse = createDurableLedger({ wasm, store: options(sparseStorage) });
  const { kit } = sparse;
  const full = createDurableHost<Snapshot, Edit, MutationDiff, never>({
    ...options(fullStorage), build: "ledger-projection", engine: "mayotray.ledger/1", tier: "full",
    kit: { ...kit, init: ({ ctx }) => kit.init({ ctx }) },
  });
  const open = { requestId: "open" };
  expect(await sparse.create(open)).toBe(await full.create(open));
  let { state: before } = await sparse.read();
  const batches: Edit[][] = [
    [account("z-bank", "asset"), account("sales", "income"), account("cash", "asset"),
      account("eu-cash", "asset", "EUR"), account("eu-sales", "income", "EUR")],
    [
      post("z-sale", 3, line("z-bank", "debit", "20"), line("sales", "credit", "20")),
      { ...post("A-fx", 2, line("cash", "debit", "12"), line("sales", "credit", "12"),
        line("eu-cash", "debit", "10", "EUR"), line("eu-sales", "credit", "10", "EUR")),
        rate: { base: "EUR", quote: "USD", numerator: "6", denominator: "5" } },
    ],
    [{ op: "archiveAccount", accountId: "z-bank" }],
    [reverse("z-sale", "returned", 4)],
    [{ op: "closePeriod", through: day(4) }, { op: "closePeriod", through: day(5) }],
    [
      account("A", "asset"), account("A.child", "asset"), { op: "archiveAccount", accountId: "A.child" },
      post("zz-after", 6, line("A", "debit", "3"), line("sales", "credit", "3")),
      { op: "closePeriod", through: day(6) },
      post("AA-after", 7, line("A", "debit", "4"), line("sales", "credit", "4")),
      { op: "closePeriod", through: day(7) },
    ],
  ];
  for (let n = 1; n <= 65; n++) {
    const edits = n === 64 ? [account("checkpoint", "equity")] : n === 65
      ? [post("after-checkpoint", 8, line("cash", "debit", "5"), line("sales", "credit", "5"))]
      : batches[n - 1] ?? [];
    const request = { requestId: `apply-${n}`, baseTx: before.tx, edits };
    expect(await sparse.apply(request)).toBe(await full.apply(request));
    const { state } = await sparse.read();
    const [expected] = await fullStorage.range(doc, before.tx, state.tx);
    expect(projectPatch({ before, state, diff: parseCanonical(expected!.diff!) as MutationDiff })).toStrictEqual(expected!.patch);
    if (!edits.length) expect(expected!.patch.map(row => row.relation)).toEqual(["meta"]);
    before = state;
  }
  expect((await sparseStorage.load(doc))?.checkpoint.revision.tx).toBe("64");
  const bytes = sparseStorage.exportBytes();
  expect(bytes).toEqual(fullStorage.exportBytes());

  const recovered = MemoryStorage.importBytes(bytes);
  const cold = createDurableLedger({ wasm, store: options(recovered) });
  const latest = await full.read();
  expect(await cold.read()).toEqual(latest);
  expect(await cold.read({ at: "6" })).toEqual(await full.read({ at: "6" }));
  const start = await cold.pin("0");
  const end = await cold.pin("65");
  expect(await cold.reexecute(await cold.slice(start.tx, end.tx, end), { start, end })).toEqual({
    grade: "re-execute", ...latest,
  });

  const continuation = await cold.branchAt(latest.revision);
  const control = await full.branchAt(latest.revision);
  const scenario = { ctx, edits: [account("speculative", "asset")] };
  expect((await continuation.withEdits(scenario)).revision).toEqual((await control.withEdits(scenario)).revision);
  await expect(cold.apply({ requestId: "refused", baseTx: "65", edits: [
    account("new", "asset"), account("cash", "asset"),
  ] })).rejects.toMatchObject({ code: "DuplicateAccount" });
  await expect(cold.revertTo({ requestId: "revert", baseTx: "65", tx: "6" })).rejects.toMatchObject({ code: "AppendOnly" });
  expect(recovered.exportBytes()).toEqual(bytes);

  const fork = { requestId: "fork", target: "ledger/branch", at: "6" };
  expect(await cold.fork(fork)).toBe(await full.fork(fork));
  expect(recovered.exportBytes()).toEqual(fullStorage.exportBytes());
});

it("does not access historical entry or close rows when projecting appends", () => {
  const { kit } = createDurableLedger({ wasm, store: options(new MemoryStorage()) });
  const { state: empty } = kit.init({ ctx });
  const { state: before } = kit.apply({ state: empty, baseTx: empty.tx, ctx, edits: received });
  const result = kit.apply({
    state: before, baseTx: before.tx, ctx, edits: [...returned, { op: "closePeriod", through: day(23) }],
  });
  function hidePrefix<T>(rows: readonly T[], length: number): readonly T[] {
    return new Proxy(rows, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key) && Number(key) < length) {
          throw new Error("Historical row accessed");
        }
        return Reflect.get(target, key, receiver);
      },
    });
  }
  const patch = projectPatch({
    ...result,
    before: { ...before, entries: hidePrefix(before.entries, before.entries.length), closes: hidePrefix(before.closes, before.closes.length) },
    state: { ...result.state, entries: hidePrefix(result.state.entries, before.entries.length),
      closes: hidePrefix(result.state.closes, before.closes.length) },
  });
  expect(patch?.map(row => row.relation)).toEqual(["close", "entry", "entry", "entry", "meta"]);
  expect(projectPatch({ ...result, before, diff: { ...result.diff, changedInputs: [] } })).toBeUndefined();
});
