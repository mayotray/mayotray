import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { run } from "@mayotray/host";
import { createLink, linkWasmUrl } from "@mayotray/link";
import {
  createWorkflow, selectWorkflow, workflowRef, type Blueprint, type Edit, type EventInput, type Snapshot,
} from "@mayotray/workflow";
import { loadWorkflowWasm } from "@mayotray/workflow/node";
import { expect, it } from "vitest";
import { blueprint, ctx, event, friday, hour, id, monday, submit, votes } from "./purchase.js";

const wasm = new WebAssembly.Module(loadWorkflowWasm());
const kit = createWorkflow({ wasm });
const init = (definition: Blueprint = blueprint) => kit.init({ ctx, blueprint: definition }).state;
const apply = (state: Snapshot, ...edits: Edit[]) => kit.apply({ state, ctx, baseTx: state.tx, edits });
const review = apply(init(), ...submit).state;
const pay = (update: Partial<EventInput> = {}): Edit => ({ op: "advance", id, event: { ...event, ...update } });

it("discovers the six-export zero-import ABI and rejects noncanonical numeric requests", () => {
  expect(WebAssembly.Module.imports(wasm)).toEqual([]);
  expect(WebAssembly.Module.exports(wasm)).toHaveLength(6);
  expect(kit.info()).toMatchObject({ kit: "mayotray.workflow", schema: 1, abi: 1 });
  for (const raw of ['{"op":"info","v":1,"v":1}', '{"op":"info","v":1.0}', '{"op":"info","v":1,"extra":0}']) {
    const bytes = run(wasm, new TextEncoder().encode(raw), { initialOutputCapacity: 1 });
    expect(JSON.parse(new TextDecoder().decode(bytes))).toMatchObject({ code: "InvalidRequest", ok: false });
  }
  for (const atUtc of [0.5, -0, NaN, Infinity, 2 ** 53]) {
    expect(() => kit.checkSlas({ state: review, atUtc })).toThrowError(expect.objectContaining({ code: "InvalidRequest" }));
  }
});

it("rejects malformed policies, unreachable nodes and reachable traps, but accepts loops with exits", () => {
  const loop = { id: "retry", from: "review", to: "review" };
  const draft = blueprint.transitions[0]!;
  expect(() => init({ ...blueprint, transitions: [...blueprint.transitions, loop] })).not.toThrow();
  expect(() => init({ ...blueprint, transitions: [draft, loop] })).toThrowError(expect.objectContaining({
    code: "Unreachable", details: { state: "paid" },
  }));
  expect(() => init({ ...blueprint, states: blueprint.states.slice(0, 2), transitions: [draft, loop] }))
    .toThrowError(expect.objectContaining({ code: "DeadEnd" }));
  for (const quorum of [{ k: 0 }, { k: 2, actors: ["one"] }, { k: 1, roles: ["a", "a"] }]) {
    expect(() => init({ ...blueprint, transitions: [...blueprint.transitions, { ...loop, quorum }] }))
      .toThrowError(expect.objectContaining({ code: "InvalidBlueprint" }));
  }
});

it("reports exact typed guard and quorum witnesses with no partial commit", () => {
  const reject = (patch: Partial<EventInput>, code: string, details: object) => {
    expect(() => apply(review, pay(patch))).toThrowError(expect.objectContaining({ code, details }));
  };
  reject({ fields: [] }, "MissingField", { field: "invoice" });
  for (const [name, value] of [
    ["cents", { kind: "integer", value: 99_999 }], ["cents", { kind: "string", value: "100000" }],
    ["verified", { kind: "boolean", value: false }], ["currency", { kind: "string", value: "usd" }],
  ] as const) {
    reject({ fields: event.fields!.map(f => f.name === name ? { name, value } : f) }, "GuardFailed", { field: name });
  }
  reject({ approvals: [votes[0]!] }, "QuorumMissing", { missingActors: ["director"], missingRoles: ["legal"], needed: 1 });
  reject({ approvals: [{ actor: "clerk", atUtc: friday }] }, "Ineligible", { actor: "clerk" });
  reject({ approvals: [votes[0]!, { actor: "cfo", role: "legal", atUtc: monday }] }, "DuplicateApproval", { actor: "cfo" });
  reject({ actor: "agent", approvals: [{ actor: "buyer", role: "legal", atUtc: friday }] }, "SelfApproval", { actor: "buyer" });
  reject({ actor: "agent", approvals: [{ actor: "agent", role: "legal", atUtc: friday }] }, "SelfApproval", { actor: "agent" });
  expect(review.instances[0]!.log).toHaveLength(1);
});

it("binds exact evidence to transition keys, rejects tampering, and round-trips sparse rows", () => {
  const paid = apply(review, pay({ approvals: votes })).state;
  const retry = apply(paid, pay({ approvals: votes }));
  expect(retry.state.instances).toEqual(paid.instances);
  expect(retry.diff).toMatchObject({ changedInputs: [], recomputedDependents: [] });
  expect(() => apply(paid, pay({ cause: "changed", approvals: votes }))).toThrowError(/KeyMismatch/);
  expect(() => kit.apply({ state: paid, baseTx: "0", ctx, edits: [] })).toThrowError(expect.objectContaining({
    code: "Conflict", details: { headTx: "2" },
  }));
  const forged = structuredClone(paid);
  forged.instances[0]!.log[1]!.approvals[0]!.actor = "buyer";
  expect(() => kit.validate({ state: forged })).toThrowError(/InvalidSnapshot/);
  const many = apply(paid, { op: "start", id: "A", requester: "buyer", atUtc: 1 }).state;
  const rows = kit.toRows(many);
  expect(kit.fromRows(rows.reverse())).toEqual(many);
  expect(() => kit.fromRows([...rows, rows[1]!])).toThrow(TypeError);
  expect(() => kit.fromRows([{ ...rows[1]!, key: '["forged"]' }, ...rows.slice(2)])).toThrow(TypeError);
});

it("counts UTC business windows across a weekend and stops clocks on cancellation", () => {
  const check = (atUtc: number) => kit.checkSlas({ state: review, atUtc });
  expect(check(friday)).toEqual([{ id, state: "review", elapsedMs: 0, deadlineUtc: monday + hour,
    status: "on_track", escalationTargets: ["ops"] }]);
  expect(check(friday + hour - 1)[0]?.status).toBe("on_track");
  expect(check(friday + hour)).toEqual(check(monday));
  expect(check(monday)[0]).toMatchObject({ elapsedMs: hour, status: "warning" });
  expect(check(monday + hour)[0]).toMatchObject({ elapsedMs: 2 * hour, status: "breached" });
  expect(() => check(friday - 1)).toThrowError(/InvalidTimestamp/);
  const cancelled = apply(review, pay({ transition: "cancel" })).state;
  expect(kit.checkSlas({ state: cancelled, atUtc: monday })).toEqual([]);
});

it("publishes precise Link changes for state and staged approval selectors", () => {
  assert(linkWasmUrl);
  const link = createLink(readFileSync(linkWasmUrl));
  const state = workflowRef("state", id);
  const approval = workflowRef("approval", id);
  const pending = apply(review, pay({ staged: true }));
  expect(pending.diff.recomputedDependents).toEqual([{ element: approval }]);
  expect(link.validateScalar(selectWorkflow(pending.state, approval))).toEqual({ kind: "text", value: "pending" });
  expect(() => apply(pending.state, pay({ key: "other", transition: "cancel" }))).toThrowError(/PendingApproval/);
  const vote = (i: number): Edit => ({ op: "approve", id, key: event.key, approval: votes[i]! });
  const first = apply(pending.state, vote(0), vote(0));
  expect(first.diff.recomputedDependents).toEqual([]);
  expect(first.state.instances[0]!.log[1]!.approvals).toHaveLength(1);
  const done = apply(first.state, vote(1));
  expect(link.validateScalar(selectWorkflow(done.state, state))).toEqual({ kind: "text", value: "paid" });
  const registry = link.add(link.init(), ["doc", "ledger", "table", "facts"].map((target, i) => ({
    id: target, enabled: true, mode: "push" as const, transform: "copy",
    source: { doc: "orders", element: i % 2 ? approval : state },
    target: { doc: target, element: { named: { namespace: `mayotray.${target}`, key: id } } },
  })));
  const deliveries = link.plan({
    state: registry, sourceDoc: "orders", sourceRev: { engine: done.state.engine, digest: "a".repeat(64), tx: done.state.tx },
    changes: done.diff.recomputedDependents,
  }).deliveries;
  expect(deliveries.map(d => d.link.target.doc).sort()).toEqual(["doc", "facts", "ledger", "table"]);
});

it("accepts only the canonical UTC context, on requests and in supplied snapshots", () => {
  const refused = expect.objectContaining({ code: "InvalidContext" });
  const state = init();
  expect(() => kit.init({ ctx: { ...ctx, seed: "9223372036854775807" }, blueprint })).not.toThrow();
  for (const change of [
    { seed: "9223372036854775808" }, { seed: "18446744073709551615" }, { seed: "01" }, { timeZone: "Mars/Olympus" },
    { timeZone: "America/Chicago" }, { timeZone: "utc" }, { timeZone: "" }, { tzVersion: "9999z" }, { tzVersion: "" },
  ]) {
    const invalid = { ...ctx, ...change };
    expect(() => kit.init({ ctx: invalid, blueprint }), JSON.stringify(change)).toThrowError(refused);
    expect(() => kit.apply({ state, ctx: invalid, baseTx: "0", edits: [...submit] })).toThrowError(refused);
    expect(() => kit.transition({ state, ctx: invalid, baseTx: "0", target: state })).toThrowError(refused);
    expect(() => kit.validate({ state: { ...state, ctx: invalid } })).toThrowError(refused);
  }
});
