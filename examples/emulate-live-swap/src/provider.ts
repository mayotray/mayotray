import assert from "node:assert/strict";
import { origin } from "./transport.js";
import type { Fetch } from "./transport.js";

export function provider(token: string) {
  const paths = ["/v1/payment_intents", "/v1/payment_intents/inv1/confirm", "/v1/refunds"];
  let requests = 0;
  let invoice: unknown;
  const fetch: Fetch = async request => {
    assert.equal(request.url, origin + paths[requests]);
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
    assert.equal(request.headers.get("idempotency-key"), ["create", "confirm", "refund"][requests]);
    const body: unknown = await request.json();
    if (requests === 0) invoice = body;
    const event = [
      null,
      { id: "evt_1", type: "invoice.paid", payload: invoice },
      { id: "evt_2", type: "charge.refunded", payload: invoice },
    ][requests++];
    return Response.json({ event, debug: token }, {
      status: requests === 1 ? 201 : 200, headers: { "set-cookie": `session=${token}` },
    });
  };
  return { fetch, requests: () => requests };
}
