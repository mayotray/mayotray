import { readFileSync } from "node:fs";
import {
  createEmulate, emulateRef, selectEmulate, slackBlueprint, slackSeed,
} from "@mayotray/emulate";
import type { Edit, Snapshot } from "@mayotray/emulate";
import { loadEmulateWasm } from "@mayotray/emulate/node";
import { expect, it } from "vitest";

const ctx = { clockMs: "100", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const kit = createEmulate({ wasm: loadEmulateWasm() });
const headers = [{ key: "authorization", value: "Bearer mock-slack" }];
const field = (key: string, value: string) => ({ key, value: { kind: "text", value } } as const);
const apply = (state: Snapshot, edit: Edit) => kit.apply({ ctx, state, baseTx: state.tx, edits: [edit] });

it("runs a JSON-only chat fixture with channel guards, Link sender binding and webhook delivery intents", () => {
  const fixture = JSON.parse(JSON.stringify({ blueprint: slackBlueprint, seed: slackSeed }));
  const { state } = kit.init({ ctx, ...fixture });
  const post: Edit = {
    op: "request", request: {
      service: "slack", method: "POST", path: "/api/chat/postMessage", headers,
      body: [field("channel", "ops"), field("text", "Build complete"), field("id", "m1")],
    },
  };
  const missing = apply(state, post);
  expect(missing.response.status).toBe(404);
  expect(missing.state).toEqual(state);
  const channel = apply(state, {
    op: "request", request: {
      service: "slack", method: "POST", path: "/api/conversations/create", headers,
      body: [field("id", "ops"), field("name", "Operations")],
    },
  });
  expect(channel.response.status).toBe(201);
  const value = { kind: "text", value: "release-bot" } as const;
  const bound = apply(channel.state, { op: "bindInput", service: "slack", name: "sender", value });
  const sent = apply(bound.state, post);
  expect(sent.response.status).toBe(200);
  const element = emulateRef("field", "slack.messages/m1#sender");
  expect(selectEmulate(sent.state, element)).toEqual(value);
  expect([...sent.diff.changedInputs, ...sent.diff.recomputedDependents]).toContainEqual({ element });
  const [event] = sent.events;
  expect(event).toMatchObject({ type: "message.posted", payload: sent.response.body });
  expect(sent.state.world.deliveries).toMatchObject([{ id: event!.deliveries[0], state: "pending", subscriptionId: "archive" }]);
  const history = apply(sent.state, {
    op: "request", request: {
      service: "slack", method: "GET", path: "/api/conversations/history", headers, query: [{ key: "channel", value: "ops" }],
    },
  });
  expect(history.response.rows).toEqual([sent.response.body]);
});

it("executes the README's data-only courier provider and projects only declared Link values", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const fixture = JSON.parse(readme.split("```json")[1]!.split("```")[0]!);
  const { state } = kit.init({ ctx, ...fixture });
  const value = { kind: "i64Decimal", value: "9007199254740993" } as const;
  const bound = apply(state, { op: "bindInput", service: "courier", name: "rate", value });
  expect(selectEmulate(bound.state, emulateRef("input", "courier/rate"))).toEqual(value);
  const shipped = apply(bound.state, {
    op: "request", request: {
      service: "courier", method: "POST", path: "/parcels",
      headers: [{ key: "authorization", value: "Bearer mock-courier" }, { key: "idempotency-key", value: "ship" }],
      body: [field("id", "p1")],
    },
  });
  expect(shipped.response.status).toBe(201);
  const cost = emulateRef("field", "courier.parcels/p1#cost");
  expect(selectEmulate(state, cost)).toEqual({ kind: "blank" });
  expect(selectEmulate(shipped.state, cost)).toEqual(value);
  const event = shipped.events[0]!;
  expect(selectEmulate(shipped.state, emulateRef("event", `courier/${event.id}`))).toEqual({ kind: "text", value: "parcel.created" });
  expect(selectEmulate(shipped.state, emulateRef("delivery", `courier/${event.deliveries[0]}`)))
    .toEqual({ kind: "text", value: "pending" });
  expect(() => emulateRef("input", "courier/rate/extra")).toThrow("InvalidRequest");
  expect(() => selectEmulate(shipped.state, { named: { ...cost.named, key: `${cost.named.key}#extra` } }))
    .toThrow("InvalidRequest");
});

it("never lets an untrusted argument replace an ABI frame header or execute a getter", () => {
  for (const input of [{ ctx, v: 2 }, { ctx, op: "audit" }]) {
    expect(() => kit.init(input)).toThrow("InvalidRequest");
  }
  const accessor = Object.defineProperty({}, "ctx", {
    enumerable: true,
    get() { throw new Error("getter invoked"); },
  });
  expect(() => kit.init(accessor as { ctx: typeof ctx })).toThrow("InvalidRequest");
});
