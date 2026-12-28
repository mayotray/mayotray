import type { Ctx, Tx } from "@mayotray/host";
import type { Change, Scalar } from "@mayotray/link";

export type { Scalar } from "@mayotray/link";
export type WasmSource = WebAssembly.Module | BufferSource;
export type EmulateOptions = { wasm: WasmSource };
export type Field = { key: string; value: Scalar };
export type Payload = readonly Field[];
export type Headers = readonly { key: string; value: string }[];
export type Attestation = { verified: boolean; scheme: string };
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type Request = {
  service: string;
  method: Method;
  path: string;
  headers?: Headers;
  query?: Headers;
  body?: Payload;
  attestation?: Attestation;
};
export type Response = {
  status: number;
  headers: Headers;
  body: Payload;
  rows: readonly Payload[];
  cursor: string;
  error: string;
};
export type Rule = { key: string; type: "text" | "i64" | "positive" | "boolean" | "id" | "scalar"; optional?: boolean };
export type Collection = { id: string; primaryKey: string; fields: readonly Rule[] };
export type Term = { key: string; source?: string; value?: Scalar | null; prefix?: string };
export type Step = {
  op: "guard" | "lookup" | "list" | "insert" | "patch" | "remove" | "upsert" | "increment" | "transition" | "emit" | "respond";
  collection?: string;
  key?: string;
  fields?: readonly Term[];
  sequence?: string;
  machine?: string;
  to?: string;
  event?: string;
  left?: string;
  right?: string;
  compare?: "eq" | "ne" | "lt" | "gt";
  status?: number;
  error?: string;
  sort?: string;
  filter?: string;
  headers?: readonly Term[];
};
export type Route = {
  id: string;
  method: Method | "WEBHOOK";
  path: string;
  auth?: string;
  scopes?: readonly string[];
  idempotent?: boolean;
  body?: readonly Rule[];
  query?: readonly Rule[];
  headers?: readonly Rule[];
  steps: readonly Step[];
};
export type AuthScheme = { id: string; kind: "bearer" | "attested" };
export type StateMachine = { id: string; initial: string; edges: readonly { from: string; to: string }[] };
export type SecretRef = { kind: "secret_ref"; key: string; scope: string };
export type Signing = { scheme: string; headerName: string; secretRef: SecretRef; signingInputTemplate: string };
export type Subscription = { id: string; events: readonly string[]; target: string; signing?: Signing | null };
export type Service = {
  id: string;
  version: number;
  collections: readonly Collection[];
  routes: readonly Route[];
  singletons?: readonly string[];
  sequences?: readonly string[];
  inputs?: readonly string[];
  authSchemes?: readonly AuthScheme[];
  stateMachines?: readonly StateMachine[];
  subscriptions?: readonly Subscription[];
  ttlMs?: number;
  maxRows?: number;
  maxEvents?: number;
};
export type Blueprint = { services: readonly Service[] };
export type Row = { service: string; collection: string; key: string; fields: Payload };
export type Binding = { service: string; name: string; value: Scalar };
export type Sequence = { service: string; name: string; value: string };
export type Grant = { service: string; id: string; scopes: readonly string[]; expiresAtUtc?: string };
export type Token = Grant & { opaqueValue: string; grantId?: string };
export type Seed = {
  collections?: readonly Row[];
  inputs?: readonly Binding[];
  singletons?: readonly Binding[];
  sequences?: readonly Sequence[];
  tokens?: readonly Token[];
  grants?: readonly Grant[];
};
export type Event = {
  id: string;
  service: string;
  type: string;
  payload: Payload;
  createdAtUtc: string;
  deliveries: readonly string[];
};
export type Delivery = {
  service: string;
  id: string;
  eventId: string;
  subscriptionId: string;
  target: string;
  signing: Signing | null;
  state: "pending" | "failed" | "delivered";
  attempts: number;
  lastStatus: number;
  lastAttemptAtUtc: string;
};
export type Instance = { service: string; machine: string; id: string; state: string };
export type CachedResponse = {
  service: string;
  key: string;
  fingerprint: string;
  response: Response;
  createdAtUtc: string;
  expiresAtUtc: string;
};
export type World = Required<Omit<Seed, "tokens" | "grants">> & {
  tokens: readonly Required<Token>[];
  grants: readonly Required<Grant>[];
  outbox: readonly Event[];
  deliveries: readonly Delivery[];
  stateMachines: readonly Instance[];
  idempotency: readonly CachedResponse[];
};
export type Snapshot = {
  engine: "mayotray.emulate/1";
  schema: 1;
  tx: Tx;
  ctx: Ctx;
  blueprint: Blueprint;
  world: World;
};
export type Edit =
  | { op: "request"; request: Request }
  | ({ op: "bindInput" } & Binding)
  | { op: "reset"; seed?: Seed }
  | { op: "ingestWebhook"; service: string; event: string; headers: Headers; body: Payload; attestation: Attestation }
  | { op: "recordDelivery"; service: string; deliveryId: string; result: { status: number; success: boolean } };
export type Selector = "field" | "event" | "delivery" | "input";
export type EmulateRef = { named: { namespace: "mayotray.emulate"; key: string } };
export type EmulateChange = Change & { element: EmulateRef };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: readonly EmulateChange[];
  recomputedDependents: readonly EmulateChange[];
};
export type Mutation = {
  state: Snapshot;
  diff: MutationDiff;
  response: Response;
  events: readonly Event[];
  trace: readonly string[];
};
export type Finding = { code: string; service: string; target: string };
export type Preview = Mutation & { audit: readonly Finding[] };
export type Inspection = {
  tx: Tx;
  services: number;
  collections: number;
  rows: number;
  activeTokens: number;
  pendingDeliveries: number;
  boundInputs: number;
};
export type Impact = {
  routes: readonly string[];
  collections: readonly string[];
  subscriptions: readonly string[];
  selectors: readonly string[];
};
