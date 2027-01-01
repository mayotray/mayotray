import { describe, expect, it } from "vitest";
import { canonical, loadEngine } from "@mayotray/host";
import {
  createEmulate, createEmulateKit, emulateRef, githubBlueprint, githubSeed, selectEmulate, stripeBlueprint, stripeSeed,
  type Blueprint, type Edit, type Field, type Request, type Scalar, type Snapshot,
} from "@mayotray/emulate";
import { loadEmulateWasm } from "@mayotray/emulate/node";

const wasm = new WebAssembly.Module(loadEmulateWasm());
const api = createEmulate({ wasm });
const ctx = { clockMs: "100", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const stripe = () => api.init({ ctx, blueprint: stripeBlueprint, seed: stripeSeed }).state;
const text = (key: string, value: string): Field => ({ key, value: { kind: "text", value } });
const minor = (value: string): Field => ({ key: "amount", value: { kind: "i64Decimal", value } });
const auth = (service: string) => ({ key: "Authorization", value: `Bearer mock-${service}` });
const charge = (id: string, key = "key", amount = "9223372036854775807"): Request => ({
  method: "POST", service: "stripe", path: "/v1/payment_intents",
  headers: [auth("stripe"), { key: "Idempotency-Key", value: key }],
  body: [text("id", id), minor(amount), text("currency", "USD")],
});
const apply = (state: Snapshot, edit: Edit, clockMs = ctx.clockMs) =>
  api.apply({ state, baseTx: state.tx, ctx: { ...ctx, clockMs }, edits: [edit] });
const send = (state: Snapshot, request: Request, clockMs?: string) => apply(state, { op: "request", request }, clockMs);
const github = (overrides: Partial<Request> = {}): Request => ({
  service: "github", method: "POST", path: "/repos/mayotray/demo/issues", headers: [auth("github")], ...overrides,
});

describe("REST and webhook state transitions", () => {
  it("normalizes headers and fields, replays exact responses and rejects conflicting keys until explicit expiry", () => {
    const initial = stripe();
    const first = charge("inv");
    const result = send(initial, first);
    expect(result.response.status).toBe(201);
    expect(result.response.body).toContainEqual(minor("9223372036854775807"));
    const same = {
      ...first, body: first.body!.toReversed(),
      headers: first.headers!.toReversed().map(pair => ({ ...pair, key: pair.key.toLowerCase() })),
    };
    expect(send(initial, same)).toEqual(result);
    const before = canonical(result.state);
    const hit = send(result.state, same, "86400099");
    expect(hit.response).toEqual(result.response);
    expect(hit.trace).toContain("hit key");
    const conflict = send(result.state, charge("other"));
    expect(conflict.response).toMatchObject({ status: 409, error: "Conflict" });
    for (const noop of [hit, conflict]) {
      expect(canonical(noop.state)).toBe(before);
      expect(noop.diff).toEqual({ v: 1, baseTx: "1", tx: "1", changedInputs: [], recomputedDependents: [] });
      expect(noop.events).toEqual([]);
    }
    const expired = send(result.state, charge("other"), "86400100");
    expect(expired.response.status).toBe(201);
    expect(expired.state.world.idempotency).toHaveLength(1);
    expect(expired.state.world.collections).toHaveLength(2);
  });

  it("round-trips Pipeline keys without rewriting separators and bounds keys at 255 visible ASCII characters", () => {
    const kit = createEmulateKit({ wasm });
    const initial = stripe();
    for (const key of ["inv1/charge/1/action", `${"a".repeat(96)}/payment.create/1/action`, "k".repeat(255)]) {
      const request = charge("inv1", key);
      const first = send(initial, request);
      expect(first.response.status).toBe(201);
      const saved = kit.fromRows(kit.toRows(first.state));
      expect(api.validate({ state: saved })).toEqual({ tx: "1" });
      expect(saved.world.idempotency[0]?.key).toBe(key);
      const hit = send(saved, request);
      expect(hit.response).toEqual(first.response);
      expect(hit.state).toEqual(saved);
      expect(hit.events).toEqual([]);
    }
    for (const key of ["", "a b", "a\tb", "é", "k".repeat(256)]) {
      const refused = send(initial, charge("inv1", key));
      expect(refused.response).toMatchObject({ status: 400, error: "IdempotencyKeyRequired" });
      expect(refused.state).toEqual(initial);
    }
  });

  it("authenticates rotated credentials before replaying new and legacy fingerprints", () => {
    const token = stripeSeed.tokens![0]!;
    const initial = api.init({ ctx, blueprint: stripeBlueprint, seed: { tokens: [
      { ...token, expiresAtUtc: "101" }, { ...token, id: "next", opaqueValue: "mock-next" },
      { ...token, id: "limited", opaqueValue: "mock-limited", scopes: [] },
    ] } }).state;
    const original = charge("inv", "payment", "900");
    const first = send(initial, original);
    expect(first.response.status).toBe(201);
    expect(first.state.world.idempotency[0]!.fingerprint).not.toContain("authorization");
    const legacy = structuredClone(first.state);
    legacy.world.idempotency[0]!.fingerprint = canonical({
      ...original, query: [], attestation: null, body: [minor("900"), text("currency", "USD"), text("id", "inv")],
      headers: original.headers!.map(pair => ({ ...pair, key: pair.key.toLowerCase() })),
    });
    const retry = (credential: string, amount = "900") => ({
      ...charge("inv", "payment", amount), headers: [auth(credential), original.headers![1]!],
    });
    for (const state of [first.state, legacy]) {
      const before = canonical(state);
      expect(api.validate({ state })).toEqual({ tx: "1" });
      const hit = send(state, retry("next"), "101");
      expect(hit.response).toEqual(first.response);
      expect(hit.trace).toContain("hit payment");
      expect(canonical(hit.state)).toBe(before);
      expect(hit.events).toEqual([]);
      expect(send(state, retry("next", "901"), "101").response).toMatchObject({ status: 409, error: "Conflict" });
      expect(send(state, retry("invalid"), "101").response.status).toBe(401);
      expect(send(state, original, "101").response.status).toBe(401);
      expect(send(state, retry("limited"), "101").response.status).toBe(403);
    }
    const replaced = structuredClone(legacy);
    replaced.world.tokens.find(t => t.id === token.id)!.opaqueValue = "mock-replacement";
    expect(send(replaced, retry("next"), "101").response).toEqual(first.response);
  });

  it("keeps method, path, actor header and query in the idempotency comparison", () => {
    const route = {
      path: "/pay/:id", idempotent: true, steps: [{ op: "respond" }],
      headers: [{ key: "x-actor", type: "id" }], query: [{ key: "currency", type: "text" }],
    } as const;
    const blueprint: Blueprint = { services: [{ id: "payments", version: 1, collections: [], routes: [
      { ...route, id: "create", method: "POST" }, { ...route, id: "update", method: "PUT" },
    ] }] };
    const initial = api.init({ ctx, blueprint }).state;
    const key = { key: "idempotency-key", value: "inv1/charge/1/action" };
    const req: Request = {
      service: "payments", method: "POST", path: "/pay/inv1",
      headers: [key, { key: "x-actor", value: "a" }], query: [{ key: "currency", value: "USD" }],
    };
    const { state } = send(initial, req);
    expect(state.tx).toBe("1");
    for (const change of [
      { method: "PUT" }, { path: "/pay/inv2" }, { headers: [key, { key: "x-actor", value: "b" }] },
      { query: [{ key: "currency", value: "EUR" }] },
    ] as const) {
      expect(send(state, { ...req, ...change }).response.status).toBe(409);
    }
    expect(send(state, { ...req, headers: [...req.headers!, auth("unexpected")] }).response.status).toBe(400);
  });

  it("authenticates before replay and fails closed on ambiguity, invalid amounts and missing grants", () => {
    const req = charge("p");
    const empty = stripe();
    const { state } = send(empty, req);
    const bad = [
      { ...req, headers: [] }, { ...req, headers: [auth("stripe")] },
      { ...req, headers: [...req.headers!, { key: "idempotency-key", value: "key" }] },
      ...[".", "..", "//", "%2F", "%252E", "\\", "?", "#", "é"].map(value => ({ ...req, path: `/v1/${value}` })),
    ];
    for (const candidate of bad) {
      const denied = send(state, candidate);
      expect(denied.response.status).toBeGreaterThanOrEqual(400);
      expect(denied.state).toEqual(state);
    }
    for (const value of ["01", "-0", "-1", "0", "9223372036854775808", "1.0"]) {
      expect(send(empty, charge("x", "pay", value)).response.status).toBe(422);
    }
    const token = stripeSeed.tokens![0]!;
    const init = (scopes: string[]) => api.init({ ctx, blueprint: stripeBlueprint, seed: {
      tokens: [{ ...token, scopes, grantId: "g" }],
      grants: [{ service: "stripe", id: "g", scopes, expiresAtUtc: "101" }],
    } }).state;
    expect(send(init([]), req).response.status).toBe(403);
    const charged = send(init(["payments"]), req).state;
    expect(send(charged, req, "101").response.status).toBe(401);
    const advanced = apply(charged, { op: "bindInput", service: "stripe", name: "price", value: { kind: "blank" } }, "101");
    expect(api.audit({ state: advanced.state })).toMatchObject([{ code: "ExpiredToken" }]);
    expect(api.inspect({ state: advanced.state }).activeTokens).toBe(0);
    expect(() => api.init({ ctx, blueprint: githubBlueprint, seed: { ...githubSeed, grants: [] } })).toThrow("InvalidSeed");
  });

  it("publishes only changed invoice selectors, records delivery outcomes and restores forward", () => {
    const req = charge("a");
    const pending = send(stripe(), req).state;
    const confirm = { ...charge("a", "pay"), body: [], path: "/v1/payment_intents/a/confirm" };
    const edit = { op: "request", request: confirm } as const;
    const { audit, ...preview } = api.preview({ state: pending, ctx, edits: [edit] });
    expect(audit).toEqual([]);
    expect(preview).toEqual(apply(pending, edit));
    const { state, diff, events } = preview;
    expect(diff.recomputedDependents).toContainEqual({ element: emulateRef("field", "stripe.invoices/a#amount") });
    expect(diff.recomputedDependents).not.toContainEqual({ element: emulateRef("field", "stripe.payment_intents/a#amount") });
    const event = events[0]!;
    expect(api.trace({ state, target: `event/stripe/${event.id}` })).toEqual(["invoice.paid", "subscription billing pending"]);
    expect(api.impact({ state, target: "rule/stripe/confirm" })).toMatchObject({
      collections: ["invoices", "payment_intents"], subscriptions: ["billing"],
    });
    expect(api.impact({ state, target: "route/stripe/create" }).routes).toEqual(["confirm", "create", "refund"]);
    const forged = structuredClone(state);
    forged.world.idempotency[0]!.response.status = 302;
    expect(() => api.validate({ state: forged })).toThrow("InvalidSnapshot");
    expect(state.world.deliveries[0]?.signing).toMatchObject({
      headerName: "stripe-signature", scheme: "hmac-sha256", secretRef: { kind: "secret_ref", key: "billing" },
    });
    const deliveryId = event.deliveries[0]!;
    const recorded = (status: number): Edit => ({
      op: "recordDelivery", service: "stripe", deliveryId, result: { status, success: status === 204 },
    });
    const delayed = apply(state, { op: "bindInput", service: "stripe", name: "price", value: { kind: "blank" } }, "86400100");
    expect(api.audit({ state: delayed.state })).toMatchObject([{ code: "StuckDelivery" }]);
    const failure = apply(state, recorded(503));
    expect(api.audit({ state: failure.state })).toMatchObject([{ code: "FailedDelivery" }]);
    const retried = apply(failure.state, recorded(204));
    expect(retried.state.world.deliveries).toMatchObject([{ attempts: 2, state: "delivered" }]);
    expect(() => apply(retried.state, recorded(204))).toThrow("InvalidEdit");
    const reset = apply(retried.state, { op: "reset" });
    expect(reset.state.tx).toBe("5");
    expect(reset.state.world.tokens).toEqual([]);
    expect(reset.diff.recomputedDependents).toContainEqual({ element: emulateRef("delivery", `stripe/${deliveryId}`) });
    expect(apply(reset.state, { op: "reset", seed: stripeSeed }).state.world).toEqual(stripe().world);
  });

  it("sorts GitHub issues by exact sequence, filters and paginates; only attested webhooks transition them", () => {
    let { state } = api.init({ ctx, blueprint: githubBlueprint, seed: {
      ...githubSeed, sequences: [{ service: "github", name: "number", value: "9007199254740991" }],
    } });
    for (const id of ["z", "a", "b"]) {
      const body = [text("id", id), text("title", "T")];
      const created = send(state, github({ body }));
      expect(created.events[0]?.type).toBe("issues.opened");
      expect(send(created.state, github({ body })).state).toEqual(created.state);
      state = created.state;
    }
    expect(state.world.sequences[0]?.value).toBe("9007199254740994");
    const list = (cursor: string, filter = "open") => send(state, github({ method: "GET", query: [
      { key: "state", value: filter }, { key: "limit", value: "1" }, ...cursor ? [{ key: "cursor", value: cursor }] : [],
    ] })).response;
    expect(list("").cursor).toBe("z");
    expect(list("z").cursor).toBe("a");
    expect(list("a").rows[0]).toContainEqual(text("id", "b"));
    expect(list("missing").status).toBe(400);
    const label = github({ method: "PATCH", path: `${github().path}/z`, body: [text("label", "bug")] });
    state = send(state, label).state;
    const hook = {
      op: "ingestWebhook", service: "github", headers: [], event: "issues.closed",
      body: [text("id", "z")], attestation: { verified: true, scheme: "github_signature" },
    } as const;
    for (const attestation of [{ ...hook.attestation, verified: false }, { verified: true, scheme: "other" }]) {
      const denied = apply(state, { ...hook, attestation });
      expect(denied.response.status).toBe(401);
      expect(denied.state).toEqual(state);
    }
    const { audit, ...candidate } = api.preview({ state, ctx, edits: [hook] });
    expect(audit).toEqual([]);
    expect(candidate).toEqual(apply(state, hook));
    state = candidate.state;
    expect(list("", "closed").rows[0]).toContainEqual(text("label", "bug"));
    expect(apply(state, hook).response.status).toBe(409);
    const open = send(state, github({ path: `${github().path}/z/reopen` }));
    expect(send(open.state, github({ path: `${github().path}/z/close` })).events[0]?.type).toBe("issues.closed");
  });

  it("preserves all six Link tags; a late input error rolls back writes and webhook intents", () => {
    const tags: Scalar[] = [{ kind: "blank" }, { kind: "bool", value: false }, { kind: "text", value: "#N/A" },
      { kind: "floatBits", value: "8000000000000000" }, { kind: "i64Decimal", value: "-9223372036854775808" },
      { kind: "errorCode", value: "#DIV/0!" }, { kind: "errorCode", value: "#N/A" }];
    const definition = stripeBlueprint.services[0]!;
    const blueprint: Blueprint = { services: [{ ...definition, routes: definition.routes.map(route => route.id !== "create"
      ? route : { ...route, steps: [...route.steps.slice(0, -1), { op: "emit", event: "invoice.paid" },
        { op: "emit", event: "invoice.paid", fields: [{ key: "price", source: "input.price" }] }, { op: "respond" }] }) }] };
    const initial = api.init({ ctx, blueprint, seed: stripeSeed }).state;
    for (const value of tags) {
      const edit: Edit = { op: "bindInput", service: "stripe", name: "price", value };
      const preview = api.preview({ state: initial, ctx, edits: [edit] });
      expect(preview.state).toEqual(apply(initial, edit).state);
      expect(selectEmulate(preview.state, emulateRef("input", "stripe/price"))).toEqual(value);
      const result = send(preview.state, charge("abc"));
      if (value.kind === "errorCode") {
        expect(preview.audit).toMatchObject([{ code: "InputError" }]);
        expect(result.response.error).toBe("InputError");
        expect(result.events).toEqual([]);
        expect(result.state).toEqual(preview.state);
      } else {
        expect(result.events[1]?.payload).toEqual([{ key: "price", value }]);
      }
    }
  });

  it("supports custom PUT, DELETE and header rules with service-isolated state", () => {
    const blueprint: Blueprint = { services: ["a", "b"].map(id => ({
      id, version: 1, singletons: ["mode"], collections: [{ id: "values", primaryKey: "id", fields: [{ key: "id", type: "id" }] }],
      routes: [
        { id: "put", path: "/:key", method: "PUT", headers: [{ key: "x-version", type: "positive" }], steps: [
          { op: "upsert", collection: "values", fields: [{ key: "id", source: "params.key" }] },
          { op: "respond", headers: [{ key: "x-mode", source: "singleton.mode" }] },
        ] },
        { id: "delete", path: "/:key", method: "DELETE", steps: [
          { op: "remove", collection: "values", key: "params.key" }, { op: "respond" },
        ] },
      ],
    })) };
    const { state } = api.init({ ctx, blueprint, seed: {
      singletons: [{ service: "a", name: "mode", value: { kind: "text", value: "test" } }],
    } });
    const req: Request = { service: "a", method: "PUT", path: "/item" };
    expect(send(state, req).response.status).toBe(422);
    const put = send(state, { ...req, headers: [{ key: "X-Version", value: "2" }] });
    expect(put.response.headers).toEqual([{ key: "x-mode", value: "test" }]);
    expect(send(put.state, { ...req, method: "DELETE", service: "b" }).response.status).toBe(404);
    expect(send(put.state, { ...req, method: "DELETE" }).state.world.collections).toEqual([]);
  });

  it("reports invalid route references but refuses to execute broken worlds or unbounded pipelines", () => {
    const state = stripe();
    const service = state.blueprint.services[0]!;
    const invalid = { ...service, authSchemes: [], collections: [], subscriptions: [], routes: [
      ...service.routes.map(route => ({ ...route, auth: "", scopes: [] })), service.routes[0]!,
      { ...service.routes[2]!, id: "oops", auth: "", scopes: [], steps: [{ op: "emit", event: "no" }, { op: "respond" }] },
    ] } as const;
    const broken = { ...state, blueprint: { services: [invalid] } };
    expect(api.audit({ state: broken }).map(x => x.code)).toEqual(expect.arrayContaining([
      "MissingCollection", "MissingSubscription", "DuplicateId", "DuplicatePath", "MissingAuthScheme",
    ]));
    expect(() => send(broken, charge("a"))).toThrow("InvalidBlueprint");
    const engine = loadEngine(wasm);
    const bad = { ...service, routes: [{ ...service.routes[0], steps: Array(33).fill({ op: "respond" }) }] };
    expect(engine.run({ op: "init", v: 1, ctx, blueprint: { services: [bad] } })).toMatchObject({ code: "LimitExceeded" });
    expect(engine.run({ op: "info", v: 1, kind: "primitive" })).toMatchObject({ code: "InvalidRequest" });
    expect(api.validate({ state })).toEqual({ tx: "0" });
  });
});
