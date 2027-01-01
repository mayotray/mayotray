import assert from "node:assert/strict";
import { emulateRef } from "@mayotray/emulate";
import { compileBuild, MemoryStorage, UseLog } from "@mayotray/host";
import type { BrainPort, CommitPin } from "@mayotray/host";
import { createDurableLedger } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { createLink } from "@mayotray/link";
import type { Change, ElementRef, LinkSpec } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createDurablePipeline } from "@mayotray/pipeline";
import { loadPipelineWasm } from "@mayotray/pipeline/node";
import { createDurableWorkflow, workflowRef } from "@mayotray/workflow";
import { loadWorkflowWasm } from "@mayotray/workflow/node";
import type { Observation } from "./transport.js";

const date = "2026-03-01";
const atUtc = Date.parse(`${date}T00:00:00Z`);
export const ctx = { clockMs: String(atUtc), seed: "7", timeZone: "UTC", tzVersion: "2026e" };
export const revision = ({ tx, engine, stateDigest: digest }: CommitPin) => ({ tx, engine, digest });
const mappingVersion = "stripe-usd-v1";
export function store(doc: string, brain: BrainPort, storage = new MemoryStorage()) {
  return {
    doc, brain, storage, actor: "checkout", requireBuild: true, sampleContext: () => ctx,
    sampleRecordedAtMs: () => String(atUtc),
    authorize: (input: { actor: string; doc: string }) => input.doc === doc && input.actor === "checkout",
  };
}

export type Source = { pin: CommitPin; changes: Change[] };

export async function settle(brain: BrainPort, start: CommitPin, observations: Observation[], sources: Source[]) {
  const paid = observations[1]?.event;
  const refund = observations[2]?.event;
  assert(paid?.type === "invoice.paid" && refund?.type === "charge.refunded");
  const link = createLink(loadLinkWasm());
  const ledger = createDurableLedger({ wasm: compileBuild(loadLedgerWasm()), store: store("books", brain) });
  const pipeline = createDurablePipeline({ wasm: compileBuild(loadPipelineWasm()), store: store("receipts", brain) });
  const workflow = createDurableWorkflow({
    wasm: compileBuild(loadWorkflowWasm()), store: store("reviews", brain),
    blueprint: {
      id: "refund-review", states: [{ id: "review", kind: "initial" }, { id: "reconciled", kind: "terminal" }],
      transitions: [{ id: "close", from: "review", to: "reconciled", required: ["invoice"],
        quorum: { k: 1, roles: ["finance"], distinctFromRequester: true } }],
    },
  });
  await workflow.create({ requestId: "open" });
  await ledger.create({ requestId: "open" });
  await ledger.apply({ requestId: "accounts", baseTx: "0", edits: [
    { op: "createAccount", id: "cash", currency: "USD", kind: "asset" },
    { op: "createAccount", id: "sales", currency: "USD", kind: "income" },
  ] });
  await pipeline.create({ requestId: "open" });
  await pipeline.apply({ requestId: "define", baseTx: "0", edits: [{ op: "setDefinition", definition: {
    name: "Capture paid invoice", version: 1,
    nodes: [{ id: "paid", kind: "trigger" }, { id: "receipt", kind: "sink" }],
    edges: [{ from: "paid", to: "receipt" }],
  } }] });

  const sourceDoc = start.doc;
  const binding = (id: string, source: ElementRef, doc: string, element: ElementRef): LinkSpec => ({
    id, mode: "push", enabled: true, transform: mappingVersion,
    source: { doc: sourceDoc, element: source }, target: { doc, element },
  });
  const invoice = emulateRef("field", "stripe.invoices/inv1#amount");
  const payment = emulateRef("event", `stripe/${paid.id}`);
  const reversal = emulateRef("event", `stripe/${refund.id}`);
  let state = link.add(link.init(), [
    binding("post", invoice, "books", { named: { namespace: "mayotray.ledger", key: `entry/${paid.id}` } }),
    binding("receipt", payment, "receipts", { named: { namespace: "mayotray.pipeline", key: `run/${paid.id}` } }),
    binding("reverse", reversal, "books", { named: { namespace: "mayotray.ledger", key: `entry/${refund.id}` } }),
    binding("review", reversal, "reviews", workflowRef("state", refund.id)),
  ]);
  for (const { id: linkId } of state.links) {
    state = link.ackObserved({ state, linkId, sourceRev: revision(start), changes: [] });
  }
  const balances: string[] = [];
  for (const [index, { pin, changes }] of sources.entries()) {
    const sourceRev = revision(pin);
    const input = { sourceDoc, sourceRev, changes };
    const { deliveries } = link.plan({ ...input, state });
    const event = observations[index]!.event;
    const expected = !event ? [] : event.type === "invoice.paid" ? ["post", "receipt"] : ["reverse", "review"];
    assert.deepEqual(deliveries.map(item => item.link.id).sort(), expected);
    for (const { id: linkId } of state.links) {
      const delivery = deliveries.find(item => item.link.id === linkId);
      if (!delivery) {
        state = link.ackObserved({ state, linkId, sourceRev, changes });
        continue;
      }
      assert(event);
      const requestId = delivery.requestId;
      const txMeta = { cause: "derived" as const, evidenceRefs: [pin.commitDigest], inputTags: { mappingVersion } };
      const payload = event.payload.map(({ key, value }) => ({ key, value: link.validateScalar(value) }));
      let target: CommitPin;
      if (linkId === "receipt") {
        await pipeline.apply({ requestId, txMeta, baseTx: (await pipeline.head()).tx,
          edits: [{ op: "startRun", runId: event.id, atUtc, payload }] });
        target = await pipeline.pin();
      } else if (linkId === "review") {
        const invoice = payload.find(item => item.key === "id")?.value;
        assert(invoice?.kind === "text");
        await workflow.apply({ requestId, txMeta, baseTx: (await workflow.head()).tx, edits: [
          { op: "start", id: event.id, requester: "checkout", atUtc },
          { op: "advance", id: event.id, event: {
            actor: "checkout", atUtc, cause: event.type, key: event.id, transition: "close", staged: true,
            fields: [{ name: "invoice", value: { kind: "string", value: invoice.value } }],
          } },
        ] });
        target = await workflow.pin();
      } else {
        const baseTx = (await ledger.head()).tx;
        if (linkId === "post") {
          const amount = payload.find(item => item.key === "amount")?.value;
          const currency = payload.find(item => item.key === "currency")?.value;
          assert(amount?.kind === "i64Decimal" && currency?.kind === "text" && currency.value === "USD");
          const line = { amount: amount.value, currency: currency.value };
          await ledger.apply({ requestId, txMeta, baseTx, edits: [{ op: "post", id: event.id, date, lines: [
            { ...line, side: "debit", accountId: "cash" }, { ...line, side: "credit", accountId: "sales" },
          ] }] });
        } else {
          await ledger.apply({ requestId, txMeta, baseTx,
            edits: [{ op: "reverse", id: event.id, entryId: paid.id, date }] });
        }
        target = await ledger.pin();
        balances.push((await ledger.explainBalance({ accountId: "sales" })).balance);
      }
      state = link.recordDelivery({ state, linkId, sourceRev, outcome: {
        kind: "applied", targetTx: target.tx, targetRev: revision(target), requestId, mappingVersion,
      } });
    }
    assert.deepEqual(link.plan({ ...input, state }).deliveries, []);
  }
  const [pending] = (await workflow.read()).state.instances;
  assert(pending?.status === "pending");
  await workflow.apply({ requestId: "reconcile", baseTx: (await workflow.head()).tx, edits: [
    { op: "approve", id: refund.id, key: refund.id, approval: { actor: "controller", role: "finance", atUtc } },
  ] });
  const [review] = (await workflow.read()).state.instances;
  assert(review?.status === "approved" && review.state === "reconciled");
  const members = [sources.at(-1)!.pin, await ledger.pin(), await pipeline.pin(), await workflow.pin()];
  const cut = link.checkCut({ state, members: members.map(({ doc, tx, stateDigest: digest }) => ({ doc, tx, digest })) });
  assert(cut.consistent && cut.settled);
  const { entries } = (await ledger.read()).state;
  assert.equal(entries[1]?.reverses, paid.id);
  const [run] = (await pipeline.read()).state.runs;
  assert(run && run.id === paid.id && run.status === "completed");
  const receipt = run.steps.find(step => step.nodeId === "receipt")?.output;
  assert.deepEqual(receipt, paid.payload);
  const inputPins = [sources[1]!.pin, ...members];
  return new UseLog().publish({ report: "stripe-checkout", inputPins }, () => ({
    builds: inputPins.map(pin => pin.buildDigest), checks: { mappingVersion, cut },
    output: { balances, entries, run: { id: run.id, status: run.status, receipt },
      review: { id: review.id, before: pending.status, after: review.status, state: review.state }, cursors: state.cursors },
  }));
}
