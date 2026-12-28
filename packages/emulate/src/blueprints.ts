import type { Blueprint, Route, Rule, Seed, Step, Term } from "./types.js";

const id: Rule = { key: "id", type: "id" };
const payment = [id, { key: "amount", type: "positive" }, { key: "currency", type: "text" }] as const;
const write = { auth: "bearer", scopes: ["payments"], idempotent: true } as const;
const copy = (source: string, rules: readonly Rule[]): Term[] => rules.map(({ key }) => ({ key, source: `${source}.${key}` }));
const text = (key: string, value: string): Term => ({ key, value: { kind: "text", value } });

export const stripeBlueprint: Blueprint = {
  services: [{
    id: "stripe", version: 1,
    inputs: ["price"],
    collections: [
      { id: "payment_intents", primaryKey: "id", fields: [...payment, { key: "status", type: "text" }] },
      { id: "invoices", primaryKey: "id", fields: payment },
    ],
    authSchemes: [{ id: "bearer", kind: "bearer" }],
    stateMachines: [{
      id: "payment", initial: "new",
      edges: [{ from: "new", to: "pending" }, { from: "pending", to: "paid" }, { from: "paid", to: "refunded" }],
    }],
    subscriptions: [{
      id: "billing", events: ["invoice.paid", "charge.refunded"], target: "https://example.invalid/billing",
      signing: {
        scheme: "hmac-sha256", headerName: "stripe-signature", signingInputTemplate: "{timestamp}.{body}",
        secretRef: { kind: "secret_ref", scope: "stripe", key: "billing" },
      },
    }],
    routes: [
      {
        id: "create", method: "POST", path: "/v1/payment_intents", ...write, body: payment,
        steps: [
          { op: "insert", collection: "payment_intents", fields: [...copy("body", payment), text("status", "pending")] },
          { op: "transition", machine: "payment", key: "body.id", to: "pending" },
          { op: "respond", status: 201 },
        ],
      },
      {
        id: "confirm", method: "POST", path: "/v1/payment_intents/:id/confirm", ...write,
        steps: [
          { op: "lookup", collection: "payment_intents", key: "params.id" },
          { op: "transition", machine: "payment", key: "params.id", to: "paid" },
          { op: "patch", collection: "payment_intents", key: "params.id", fields: [text("status", "paid")] },
          { op: "insert", collection: "invoices", fields: copy("row", payment) },
          { op: "emit", event: "invoice.paid" },
          { op: "respond", status: 200 },
        ],
      },
      {
        id: "refund", method: "POST", path: "/v1/refunds", ...write, body: [id],
        steps: [
          { op: "lookup", collection: "invoices", key: "body.id" },
          { op: "transition", machine: "payment", key: "body.id", to: "refunded" },
          { op: "patch", collection: "payment_intents", key: "body.id", fields: [text("status", "refunded")] },
          { op: "emit", event: "charge.refunded", fields: copy("row", payment) },
          { op: "respond", status: 200 },
        ],
      },
      {
        id: "quote", method: "POST", path: "/v1/quote", auth: "bearer", scopes: ["payments"],
        steps: [{ op: "respond", status: 200, fields: [{ key: "price", source: "input.price" }] }],
      },
    ],
  }],
};

export const stripeSeed: Seed = {
  tokens: [{ service: "stripe", id: "payments", opaqueValue: "mock-stripe", scopes: ["payments"] }],
};

const issues = "/repos/:owner/:repo/issues";
const repo: Step[] = [
  { op: "lookup", collection: "repos", key: "params.repo" },
  { op: "guard", left: "params.owner", right: "row.owner", compare: "eq", status: 404, error: "NotFound" },
];
const issueAuth = { auth: "bearer", scopes: ["issues"] } as const;
const issueBody: Rule[] = [id, { key: "title", type: "text" }];

function issueState(state: "open" | "closed", key: string): Step[] {
  return [
    { op: "lookup", collection: "issues", key },
    { op: "transition", machine: "issue", key, to: state },
    { op: "patch", collection: "issues", key, fields: [text("state", state)] },
  ];
}

function issueAction(action: "close" | "reopen"): Route {
  return {
    id: action, method: "POST", path: `${issues}/:id/${action}`, ...issueAuth,
    steps: [
      ...repo, ...issueState(action === "close" ? "closed" : "open", "params.id"),
      { op: "emit", event: action === "close" ? "issues.closed" : "issues.reopened" },
      { op: "respond", status: 200 },
    ],
  };
}

export const githubBlueprint: Blueprint = {
  services: [{
    id: "github", version: 1, sequences: ["number"],
    collections: [
      { id: "repos", primaryKey: "id", fields: [id, { key: "owner", type: "id" }] },
      {
        id: "issues", primaryKey: "id",
        fields: [...issueBody, { key: "number", type: "positive" }, { key: "state", type: "text" },
          { key: "label", type: "text", optional: true }],
      },
    ],
    authSchemes: [{ id: "bearer", kind: "bearer" }, { id: "github_signature", kind: "attested" }],
    stateMachines: [{
      id: "issue", initial: "new",
      edges: [{ from: "new", to: "open" }, { from: "open", to: "closed" }, { from: "closed", to: "open" }],
    }],
    subscriptions: [{
      id: "triage", events: ["issues.opened", "issues.labeled", "issues.closed", "issues.reopened"],
      target: "https://example.invalid/triage",
      signing: {
        scheme: "hmac-sha256", headerName: "x-hub-signature-256", signingInputTemplate: "{body}",
        secretRef: { kind: "secret_ref", scope: "github", key: "triage" },
      },
    }],
    routes: [
      {
        id: "create", method: "POST", path: issues, ...issueAuth, body: issueBody,
        steps: [
          ...repo,
          { op: "increment", sequence: "number" },
          { op: "insert", collection: "issues", fields: [
            ...copy("body", issueBody), { key: "number", source: "seq.number" }, text("state", "open"),
          ] },
          { op: "transition", machine: "issue", key: "body.id", to: "open" },
          { op: "emit", event: "issues.opened" },
          { op: "respond", status: 201 },
        ],
      },
      {
        id: "list", method: "GET", path: issues, ...issueAuth,
        query: [
          { key: "state", type: "text", optional: true }, { key: "limit", type: "text", optional: true },
          { key: "cursor", type: "text", optional: true },
        ],
        steps: [...repo, { op: "list", collection: "issues", filter: "state", sort: "number" }, { op: "respond", status: 200 }],
      },
      {
        id: "label", method: "PATCH", path: `${issues}/:id`, ...issueAuth, body: [{ key: "label", type: "text" }],
        steps: [
          ...repo, { op: "patch", collection: "issues", key: "params.id", fields: [{ key: "label", source: "body.label" }] },
          { op: "emit", event: "issues.labeled" }, { op: "respond", status: 200 },
        ],
      },
      issueAction("close"), issueAction("reopen"),
      {
        id: "webhook", method: "WEBHOOK", path: "issues.closed", auth: "github_signature", body: [id],
        steps: [...issueState("closed", "body.id"), { op: "respond", status: 200 }],
      },
    ],
  }],
};

export const githubSeed: Seed = {
  collections: [{ service: "github", collection: "repos", key: "demo", fields: [
    { key: "id", value: { kind: "text", value: "demo" } }, { key: "owner", value: { kind: "text", value: "mayotray" } },
  ] }],
  sequences: [{ service: "github", name: "number", value: "0" }],
  tokens: [{ service: "github", id: "issues", opaqueValue: "mock-github", scopes: ["issues"], grantId: "demo" }],
  grants: [{ service: "github", id: "demo", scopes: ["issues"] }],
};

const channel = [id, { key: "name", type: "text" }] as const;
const message = [id, { key: "channel", type: "id" }, { key: "text", type: "text" }] as const;
const chat = { auth: "bearer", scopes: ["chat"] } as const;

export const slackBlueprint: Blueprint = {
  services: [{
    id: "slack", version: 1, inputs: ["sender"],
    authSchemes: [{ id: "bearer", kind: "bearer" }],
    collections: [
      { id: "channels", primaryKey: "id", fields: channel },
      { id: "messages", primaryKey: "id", fields: [...message, { key: "sender", type: "text" }] },
    ],
    subscriptions: [{ id: "archive", events: ["message.posted"], target: "https://example.invalid/archive" }],
    routes: [
      {
        id: "create", method: "POST", path: "/api/conversations/create", ...chat, body: channel,
        steps: [{ op: "insert", collection: "channels", fields: copy("body", channel) }, { op: "respond", status: 201 }],
      },
      {
        id: "post", method: "POST", path: "/api/chat/postMessage", ...chat, body: message,
        steps: [
          { op: "lookup", collection: "channels", key: "body.channel" },
          { op: "insert", collection: "messages", fields: [...copy("body", message), { key: "sender", source: "input.sender" }] },
          { op: "emit", event: "message.posted" },
          { op: "respond", status: 200 },
        ],
      },
      {
        id: "history", method: "GET", path: "/api/conversations/history", ...chat,
        query: [{ key: "channel", type: "id" }],
        steps: [
          { op: "lookup", collection: "channels", key: "query.channel" },
          { op: "list", collection: "messages", filter: "channel", sort: "id" },
          { op: "respond", status: 200 },
        ],
      },
    ],
  }],
};

export const slackSeed: Seed = {
  inputs: [{ service: "slack", name: "sender", value: { kind: "text", value: "bot" } }],
  tokens: [{ service: "slack", id: "chat", opaqueValue: "mock-slack", scopes: ["chat"] }],
};
