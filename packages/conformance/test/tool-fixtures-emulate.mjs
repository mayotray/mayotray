import { createEmulate, stripeBlueprint, stripeSeed } from "@mayotray/emulate";
import { loadEmulateWasm } from "@mayotray/emulate/node";

const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const request = (snapshot, fields) => ({ source: { kind: "snapshot", snapshot }, limit: 16, skip: 0, ...fields });
const measure = (items, { limit, skip }, key = "rows") => {
  const rows = items.slice(skip, skip + limit);
  return { [key]: rows, total: items.length, omitted: items.length - rows.length };
};
const audit = (tx, findings, input) => ({ tx, clean: !findings.length, ...measure(findings, input, "findings") });
const post = (path, key, body = []) => ({ op: "request", request: { service: "stripe", method: "POST", path, body,
  headers: [{ key: "authorization", value: "Bearer mock-stripe" }, { key: "idempotency-key", value: key }] } });
const create = post("/v1/payment_intents", "create", [
  { key: "id", value: { kind: "text", value: "inv1" } },
  { key: "amount", value: { kind: "i64Decimal", value: "5400" } },
  { key: "currency", value: { kind: "text", value: "USD" } },
]);
const confirm = post("/v1/payment_intents/inv1/confirm", "confirm");
const denied = { op: "request", request: { ...confirm.request, headers: confirm.request.headers.slice(1) } };
const bind = { op: "bindInput", service: "stripe", name: "price", value: { kind: "i64Decimal", value: "9007199254740993" } };

let cached;
function setup() {
  if (cached) return cached;
  const sdk = createEmulate({ wasm: loadEmulateWasm() });
  const empty = sdk.init({ ctx }).state;
  const initial = sdk.init({ ctx, blueprint: stripeBlueprint, seed: stripeSeed }).state;
  const apply = (state, edit) => sdk.apply({ state, baseTx: state.tx, ctx, edits: [edit] });
  const pending = apply(initial, create).state;
  const { state: paid, events } = apply(pending, confirm);
  const fail = { op: "recordDelivery", service: "stripe", deliveryId: events[0].deliveries[0],
    result: { success: false, status: 503 } };
  return cached = { sdk, empty, initial, pending, paid, event: `event/stripe/${events[0].id}`, fail, failed: apply(paid, fail).state };
}

export const fixtures = {
  "mayotray.emulate.inspect": () => {
    const { sdk, empty, paid } = setup();
    return [empty, paid].map(state => ({ input: request(state), output: sdk.inspect({ state }) }));
  },
  "mayotray.emulate.audit": () => {
    const { sdk, empty, paid, failed } = setup();
    return [empty, paid, failed].map(state => {
      const input = request(state);
      return { input, output: audit(state.tx, sdk.audit({ state }), input) };
    });
  },
  "mayotray.emulate.trace": () => {
    const { sdk, paid: state, event } = setup();
    return ["route/stripe/confirm", event].map(target => {
      const input = request(state, { target });
      return { input, output: { tx: state.tx, target, ...measure(sdk.trace({ state, target }), input) } };
    });
  },
  "mayotray.emulate.impact": () => {
    const { sdk, paid: state } = setup();
    return ["input/stripe/price", "route/stripe/confirm"].map(target => {
      const input = request(state, { target, limit: 1 });
      const { routes, collections, subscriptions, selectors } = sdk.impact({ state, target });
      const rows = [...routes.map(route => ({ route })), ...collections.map(collection => ({ collection })),
        ...subscriptions.map(subscription => ({ subscription })), ...selectors.map(selector => ({ selector }))];
      return { input, output: { tx: state.tx, target, ...measure(rows, input) } };
    });
  },
  "mayotray.emulate.preview": () => {
    const { sdk, initial, pending, paid, fail } = setup();
    const cases = [[initial, bind], [initial, create], [pending, denied], [pending, confirm], [paid, confirm], [paid, fail]];
    return cases.map(([state, edit]) => {
      const input = request(state, { ctx, edits: [edit] });
      const { diff, response, events, trace: lines, audit: findings } = sdk.preview({ state, ctx, edits: input.edits });
      const rows = [{ response }, ...events.map(event => ({ event })), ...lines.map(trace => ({ trace }))];
      return { input, output: { tx: diff.tx, diff, audit: audit(diff.tx, findings, input), ...measure(rows, input) } };
    });
  },
};
