import { readFileSync } from "node:fs";
import { buildDigest, MemoryStorage } from "@mayotray/host";
import { compileBuild, createDurableWorkflow, createWorkflow } from "@mayotray/workflow";
import { loadWorkflowWasm } from "@mayotray/workflow/node";
import { expect, it, vi } from "vitest";
import { blueprint, event, id, monday, options, purchase, submit, votes } from "./purchase.js";

const bytes = loadWorkflowWasm();
const brain = new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"))));

it("re-executes the complete purchase history including a forward rollback", async () => {
  const { replay, paid, window, denied } = await purchase(bytes, brain);
  expect(denied).toEqual({ code: "SelfApproval", details: { actor: "buyer" } });
  expect(paid.state.instances[0]).toMatchObject({ state: "paid", status: "approved", log: [
    { transition: "submit" }, { ...event, staged: true, approvals: votes },
  ] });
  expect(window.changes.map(change => change.tx)).toEqual(["1", "2", "3", "4", "5"]);
  expect(replay).toMatchObject({ grade: "re-execute", state: { tx: "5", instances: [{ state: "review" }] } });
});

it("enforces measured builds, resolves historical kits, and detaches replay from live storage", async () => {
  const store = options(brain);
  const opaque = createDurableWorkflow({ store, wasm: new WebAssembly.Module(bytes), blueprint });
  await expect(opaque.create({ requestId: "opaque" })).rejects.toMatchObject({ code: "BuildUnavailable" });
  const wasm = compileBuild(bytes);
  const resolveKit = vi.fn(() => createWorkflow({ wasm }));
  const flow = createDurableWorkflow({ wasm, blueprint, store: { ...store, resolveKit } });
  await flow.create({ requestId: "init" });
  const start = await flow.pin();
  expect(start.buildDigest).toBe(await buildDigest(wasm));
  await flow.apply({ requestId: "submit", baseTx: "0", edits: submit });
  const end = await flow.pin();
  const slice = await flow.slice("0", end.tx, end);
  const detached = flow.reexecute;
  const result = await detached(slice, { start, end });
  expect(resolveKit).toHaveBeenCalledWith(start.buildDigest);
  expect(result.state).toEqual((await flow.snapshot()).state);
  expect(result.state).not.toBe(slice.anchor.state);
});

it("reopens sparse storage, reuses receipts and forks without changing the original", async () => {
  const storage = new MemoryStorage();
  const wasm = compileBuild(bytes);
  const store = { ...options(brain), storage };
  const flow = createDurableWorkflow({ wasm, store, blueprint });
  const receipt = await flow.create({ requestId: "create" });
  expect(await flow.create({ requestId: "create" })).toBe(receipt);
  const request = { requestId: "submit", baseTx: "0", edits: submit };
  const submitted = await flow.apply(request);
  const reopened = { ...store, storage: MemoryStorage.importBytes(storage.exportBytes()) };
  const live = createDurableWorkflow({ wasm, blueprint, store: reopened });
  expect(await live.apply(request)).toBe(submitted);
  expect(await live.checkSlas(monday, { at: "0" })).toEqual([]);
  await live.fork({ requestId: "fork", at: "1", target: "scenario" });
  const fork = createDurableWorkflow({ wasm, blueprint, store: { ...reopened, doc: "scenario" } });
  await fork.apply({ requestId: "pay", baseTx: "0", edits: [
    { op: "advance", id, event: { ...event, approvals: votes } },
  ] });
  expect((await fork.snapshot()).state.instances[0]?.state).toBe("paid");
  expect((await live.snapshot()).state.instances[0]?.state).toBe("review");
  const guest = createDurableWorkflow({ wasm, blueprint, store: { ...reopened, actor: "guest" } });
  await expect(guest.checkSlas(monday)).rejects.toMatchObject({ code: "Forbidden" });
});
