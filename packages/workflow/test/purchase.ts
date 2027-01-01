import { createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import {
  compileBuild, createDurableWorkflow, createWorkflow, selectWorkflow, workflowRef, WorkflowError,
  type Blueprint, type Edit, type EventInput, type WorkflowStoreOptions,
} from "@mayotray/workflow";
import { exportScxml, importScxml } from "@mayotray/workflow/scxml";
import descriptors from "@mayotray/workflow/scxml/tools.json" with { type: "json" };

export const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
export const friday = Date.parse("2026-03-06T16:00:00Z");
export const monday = Date.parse("2026-03-09T09:00:00Z");
export const hour = 3_600_000;
export const blueprint: Blueprint = {
  id: "purchase",
  states: [
    { id: "draft", kind: "initial" },
    { id: "review", kind: "intermediate", sla: {
      durationMs: 2 * hour, warningMs: hour, escalationTargets: ["ops"],
      window: { weekdays: ["mo", "tu", "we", "th", "fr"], startMinute: 540, endMinute: 1020 },
    } },
    { id: "paid", kind: "terminal" },
    { id: "void", kind: "cancelled" },
  ],
  transitions: [
    { id: "submit", from: "draft", to: "review" },
    { id: "cancel", from: "review", to: "void" },
    { id: "pay", from: "review", to: "paid", required: ["invoice"], guards: [
      { field: "cents", op: "gte", value: { kind: "integer", value: 100_000 } },
      { field: "currency", op: "eq", value: { kind: "string", value: "USD" } },
      { field: "verified", op: "eq", value: { kind: "boolean", value: true } },
    ], quorum: { k: 2, actors: ["director"], roles: ["finance", "legal"], distinctFromRequester: true } },
  ],
};
export const id = "PO-17";
export const submit: Edit[] = [
  { op: "start", id, atUtc: friday - 1, requester: "buyer" },
  { op: "advance", id, event: { actor: "buyer", cause: "order", atUtc: friday, key: "submit", transition: "submit" } },
];
export const event: EventInput = {
  actor: "buyer", cause: "invoice-approved", atUtc: friday, key: "release", transition: "pay",
  fields: [
    { name: "invoice", value: { kind: "string", value: "N°17" } },
    { name: "cents", value: { kind: "integer", value: 100_000 } },
    { name: "currency", value: { kind: "string", value: "USD" } },
    { name: "verified", value: { kind: "boolean", value: true } },
  ],
};
export const votes = [{ actor: "cfo", role: "finance", atUtc: monday }, { actor: "director", atUtc: monday + 2 * hour }];

export function scxmlPurchase(bytes: BufferSource) {
  const kit = createWorkflow({ wasm: bytes });
  const projection = exportScxml(blueprint, { partial: true });
  const imported = importScxml(projection.text);
  const initial = kit.init({ ctx, blueprint: imported.blueprint });
  const { state, diff } = kit.apply({ ...initial, baseTx: "0", ctx, edits: [...submit, { op: "advance", id, event }] });
  return { projection, imported, state, diff, tools: descriptors.map(tool => tool.name) };
}

export function options(brain: WebAssembly.Module): WorkflowStoreOptions {
  return {
    brain: createWasmBrainPort(brain), storage: new MemoryStorage(), doc: "purchases", actor: "operator",
    authorize: ({ actor }) => actor === "operator", sampleContext: () => ctx, sampleRecordedAtMs: () => ctx.clockMs, requireBuild: true,
  };
}

export async function purchase(bytes: BufferSource, brain: WebAssembly.Module) {
  const workflow = createDurableWorkflow({ wasm: compileBuild(bytes), blueprint, store: options(brain) });
  await workflow.create({ requestId: "create" });
  const start = await workflow.pin();
  await workflow.apply({ requestId: "submit", baseTx: "0", edits: submit });
  const denied = await workflow.apply({ requestId: "self", baseTx: "1", edits: [
    { op: "advance", id, event: { ...event, approvals: [{ actor: "buyer", role: "finance", atUtc: friday }] } },
  ] }).then(() => { throw new Error("self approval accepted"); }, error => {
    if (!(error instanceof WorkflowError) || error.code !== "SelfApproval") throw error;
    return { code: error.code, details: error.details };
  });
  const warning = await workflow.checkSlas(monday);
  const breach = await workflow.checkSlas(monday + hour);
  await workflow.apply({ requestId: "propose", baseTx: "1", edits: [
    { op: "advance", id, event: { ...event, staged: true } },
  ] });
  for (const [i, approval] of votes.entries()) {
    await workflow.apply({ requestId: `vote-${i}`, baseTx: String(2 + i), edits: [
      { op: "approve", id, key: event.key, approval },
    ] });
  }
  const paid = await workflow.snapshot();
  const status = selectWorkflow(paid.state, workflowRef("approval", id));
  await workflow.revertTo({ requestId: "restore", baseTx: "4", tx: "1" });
  const end = await workflow.pin();
  const slice = await workflow.slice("0", end.tx, end);
  const replay = await workflow.reexecute(slice, { start, end });
  const window = await workflow.changesSince({ tx: "0" });
  return { denied, warning, breach, paid, status, end, replay, window };
}
