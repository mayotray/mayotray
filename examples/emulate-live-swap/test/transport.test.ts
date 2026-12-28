import { expect, it, vi } from "vitest";
import { provider } from "../src/provider.js";
import { checkout, digest, live, order, origin, replay } from "../src/transport.js";
import type { Call, Cassette } from "../src/transport.js";

const token = "egress-only-canary";
const amount = "9007199254740993";
const contract = "stripe-v1";
const [create] = order(amount);

it("checks host, operation, path and credential before resolving or sending anything", async () => {
  const resolve = vi.fn(() => token);
  const fetch = vi.fn(provider(token).fetch);
  const options = { resolve, fetch, contract, cassette: [] };
  for (const endpoint of ["http://stripe.example.invalid", `${origin}.other.invalid`, `${origin}@other.invalid`]) {
    await expect(live({ ...options, endpoint }).dispatch(create!)).rejects.toThrow("Egress denied");
  }
  const adapter = live({ ...options, endpoint: origin });
  const invalid: Partial<Call>[] = [
    { method: "GET" }, { service: "github" }, { path: "/v1/refunds" }, { path: "/v1/x/../payment_intents" },
    { path: "/v1/%70ayment_intents" }, { path: `${create!.path}?secret=1` },
    { authorization: { ...create!.authorization, scope: "github:write" } },
    { authorization: { ...create!.authorization, key: "other" } },
    { body: [{ key: "amount", value: { kind: "errorCode", value: "#DIV/0!" } }] },
  ];
  for (const overrides of invalid) {
    await expect(adapter.dispatch({ ...create!, ...overrides })).rejects.toThrow("Egress denied");
  }
  expect(resolve).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("persists only typed observations and fails closed on a miss, ambiguity, changed pin or damaged cassette", async () => {
  const cassette: Cassette = [];
  const server = provider(token);
  const result = await checkout(live({ endpoint: origin, fetch: server.fetch, resolve: () => token, contract, cassette }), amount);
  expect(JSON.stringify({ cassette, result })).not.toContain(token);
  expect(result[1]?.event?.payload).toContainEqual({ key: "amount", value: { kind: "i64Decimal", value: amount } });
  const pin = digest(cassette);
  const offline = replay(contract, cassette, pin);
  expect(await checkout(offline, amount)).toEqual(result);
  await expect(checkout(offline, "1")).rejects.toThrow("No unique recording");
  await expect(checkout(replay("stripe-v2", cassette, pin), amount)).rejects.toThrow("No unique recording");
  const duplicate = [...cassette, cassette[0]!];
  await expect(checkout(replay(contract, duplicate, digest(duplicate)), amount)).rejects.toThrow("No unique recording");
  cassette[0]!.observation.status = 500;
  expect(() => replay(contract, cassette, pin)).toThrow("Cassette digest mismatch");
  expect(await checkout(offline, amount)).toEqual(result);
  expect(server.requests()).toBe(3);
});

it("refuses redirects, malformed scalar data and transport errors without recording or echoing secrets", async () => {
  const cassette: Cassette = [];
  for (const fetch of [
    async () => Response.redirect("https://other.invalid"),
    async () => Response.json({ event: { id: "evt_1", type: "invoice.paid", payload: [{ key: "id", value: token }] } }),
    async () => { throw new Error(token); },
  ]) {
    const adapter = live({ endpoint: origin, fetch, resolve: () => token, contract, cassette });
    await expect(adapter.dispatch(create!)).rejects.toThrow(/^Live request refused$/);
  }
  expect(cassette).toEqual([]);
});

it("stops before refunding a different amount than requested", async () => {
  const dispatch = vi.fn()
    .mockResolvedValueOnce({ status: 201, event: null })
    .mockResolvedValueOnce({ status: 200, event: { id: "evt_1", type: "invoice.paid", payload: order("1")[0]!.body } });
  await expect(checkout({ dispatch }, amount)).rejects.toThrow("Unexpected payment event");
  expect(dispatch).toHaveBeenCalledTimes(2);
});
