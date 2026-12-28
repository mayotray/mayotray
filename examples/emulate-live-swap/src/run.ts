import assert from "node:assert/strict";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createDurableEmulate, createEmulate, emulateRef, selectEmulate, stripeBlueprint, stripeSeed } from "@mayotray/emulate";
import { loadEmulateWasm } from "@mayotray/emulate/node";
import { compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { ctx, revision, settle, store } from "./links.js";
import type { Source } from "./links.js";
import { provider } from "./provider.js";
import { checkout, digest, live, order, origin, project, replay } from "./transport.js";
import type { Call, Cassette, Observation, Transport } from "./transport.js";

const amount = "9007199254740993";
const auth = { key: "authorization", value: "Bearer mock-stripe" };
const edit = ({ service, method, path, body, operation }: Call) => ({
  op: "request" as const, request: {
    service, method, path, body, headers: [auth, { key: "idempotency-key", value: operation }],
  },
});
const projection = (results: Observation[]) => results.map(({ status, event }) => ({
  statusClass: Math.floor(status / 100), event,
}));

export async function runScenario() {
  const brain = createBrain({ wasm: loadBrainWasm() });
  const wasm = compileBuild(loadEmulateWasm());
  const client = createEmulate({ wasm });
  const open = (storage: MemoryStorage) => createDurableEmulate({ wasm, store: store("stripe", brain, storage) });
  const storage = new MemoryStorage();
  const world = open(storage);
  await world.create({ requestId: "init", names: [{ blueprint: stripeBlueprint, seed: stripeSeed }] });
  const start = await world.pin();
  const sources: Source[] = [];
  const emulate: Transport = {
    async dispatch(call) {
      const { state } = await world.read();
      const edits = [edit(call)];
      const result = client.apply({ state, ctx, baseTx: state.tx, edits });
      if (result.state.tx !== state.tx) {
        await world.apply({ requestId: call.operation, baseTx: state.tx, edits });
        const committed = (await world.read()).state;
        assert.deepEqual(committed, result.state);
        for (const event of result.events) {
          assert.deepEqual(selectEmulate(committed, emulateRef("event", `stripe/${event.id}`)), { kind: "text", value: event.type });
          assert.deepEqual(selectEmulate(committed, emulateRef("field", "stripe.invoices/inv1#amount")),
            event.payload.find(field => field.key === "amount")?.value);
        }
        const { changes } = await world.changesSince({ tx: state.tx });
        assert.equal(changes.length, 1);
        const { diff } = changes[0]!;
        assert.deepEqual(diff, result.diff);
        sources.push({ pin: await world.pin(), changes: [...diff.changedInputs, ...diff.recomputedDependents] });
      }
      assert(result.events.length <= 1);
      return project(result.response.status, result.events[0] ?? null);
    },
  };
  const simulated = await checkout(emulate, amount);
  const end = await world.pin();
  const bytes = storage.exportBytes();
  const slice = await world.slice(start.tx, end.tx, end);
  const detached = await open(new MemoryStorage()).reexecute(slice, { start, end });
  assert.deepEqual(detached, { ...await world.read(), grade: "re-execute" });

  const branch = await world.branchAt(revision(start));
  const alternative = order("1250");
  const intent = await branch.withEdits({ edits: [edit(alternative[0]!)], ctx });
  const confirm = edit(alternative[1]!);
  const quote = client.preview({ state: intent.state, ctx, edits: [confirm] });
  const fork = await intent.withEdits({ edits: [confirm], ctx });
  assert.deepEqual(fork.state, quote.state);
  assert.equal(fork.revision.tx, sources[1]!.pin.tx);
  assert.notEqual(fork.revision.digest, sources[1]!.pin.stateDigest);
  const alternatePayment = project(quote.response.status, quote.events[0]).event;
  assert.deepEqual(alternatePayment?.payload, alternative[0]!.body);

  const link = createLink(loadLinkWasm());
  const error = link.validateScalar({ kind: "errorCode", value: "#DIV/0!" });
  const invalid = await branch.withEdits({ ctx, edits: [{ op: "bindInput", service: "stripe", name: "price", value: error }] });
  const refused = client.apply({ state: invalid.state, baseTx: invalid.state.tx, ctx, edits: [{
    op: "request", request: { service: "stripe", method: "POST", path: "/v1/quote", headers: [auth] },
  }] });
  assert.equal(refused.response.status, 422);
  assert.equal(refused.response.error, "InputError");
  assert.deepEqual(refused.events, []);
  assert.deepEqual(refused.state, invalid.state);
  assert.deepEqual(refused.diff.changedInputs, []);
  assert.deepEqual(refused.diff.recomputedDependents, []);
  assert.deepEqual(storage.exportBytes(), bytes);

  const contract = digest(start);
  const cassette: Cassette = [];
  const canary = "only-at-simulated-egress";
  const server = provider(canary);
  const recorded = await checkout(live({
    endpoint: origin, contract, cassette, fetch: server.fetch, resolve: () => canary,
  }), amount);
  const cassetteDigest = digest(cassette);
  const restored = await checkout(replay(contract, JSON.parse(JSON.stringify(cassette)), cassetteDigest), amount);
  assert.deepEqual(restored, recorded);
  assert.deepEqual(projection(recorded), projection(simulated));
  assert.equal(server.requests(), 3);
  const settleCheckout = (results: Observation[]) => settle(brain, start, results, sources);
  const publication = await settleCheckout(simulated);
  assert.deepEqual(await settleCheckout(recorded), publication);
  assert.deepEqual(await settleCheckout(restored), publication);
  assert.deepEqual(publication.output.balances, [amount, "0"]);

  const report = {
    scenario: "mayotray.emulate-live-swap/1", payments: projection(simulated), publication,
    transport: { contract, cassetteDigest, requests: server.requests(), restored: restored.length },
    replay: { grade: detached.grade, pin: end },
    fork: { revision: fork.revision, alternatePayment, refused: { error, status: refused.response.status } },
  };
  const proof = { start, end, slice };
  assert(!JSON.stringify({ report, proof, cassette }).includes(canary));
  return { report, proof, cassette };
}
