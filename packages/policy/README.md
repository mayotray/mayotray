# @mayotray/policy

`mayotray.policy` is a **primitive** for deciding whether a principal can take
an action on a resource. The input is a versioned vocabulary, a set of rules
and a concrete request. The result is a decision with evidence, not a grant
of authority. The engine performs no I/O and requires no other domain kit.

After npm publication, install the SDK with `npm install @mayotray/policy`.
For the durable replay example, also install `@mayotray/host` and `@mayotray/brain`
as direct dependencies.

## Review a sales quote

Suppose reps may approve a quote, but deals below a 10% margin need a VP's
approval. Declare the roles, actions and resources first. Enum declarations
use bare member names; use qualified references everywhere else.

```ts
import { createPolicy, type Edit, type Request, type Rule } from "@mayotray/policy";
import { loadPolicyWasm } from "@mayotray/policy/node";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const policy = createPolicy({ wasm: loadPolicyWasm() });
const { state: empty } = policy.init({ ctx });
const quote: Request = {
  principal: "org.Role::Rep",
  action: "sales.Action::approve_quote",
  resource: { kind: "enum_ref", value: "sales.Resource::Quote" },
  context: [{ name: "sheet_margin", value: { kind: "i64Decimal", value: "850" } }],
};
const permit: Rule = {
  id: "approve", effect: "permit", principalMatch: quote.principal,
  actionMatch: quote.action, resourceMatch: quote.resource, when: [],
};
const initial: Edit[] = [
  { op: "setVocabulary", vocabulary: {
    principal: "org.Role", action: "sales.Action", resource: "sales.Resource",
    enums: [
      { name: "org.Role", members: ["Rep", "VP_Sales"] },
      { name: "sales.Action", members: ["approve_quote", "use_key"] },
      { name: "sales.Resource", members: ["Quote"] },
    ],
    attributes: [{ name: "sheet_margin", type: "i64" }],
  } },
  { op: "putRule", rule: permit },
];
const { state: baseline } = policy.apply({ state: empty, ctx, baseTx: empty.tx, edits: initial });
const edits: Edit[] = [{ op: "putRule", rule: {
  ...permit, id: "low_margin", effect: "require_approval",
  when: [{ attribute: "sheet_margin", op: "lt", value: { kind: "i64Decimal", value: "1000" } }],
  obligations: [{ kind: "approval", role: "org.Role::VP_Sales", quorum: 1 }],
} }];
const candidate = { state: baseline, ctx, edits, requests: [quote] };
console.log(policy.impact(candidate).flips);
// [{ index: 0, before: "allow", after: "require_approval" }]
const preview = policy.preview(candidate);
if (preview.audit.findings.length) throw new Error("Review the draft before committing");
const { state, diff } = policy.apply({ state: baseline, ctx, baseTx: baseline.tx, edits });
console.log(policy.inspect({ state }), policy.audit({ state }));
const proof = policy.trace({ state, request: quote });
console.log(proof.decision, proof.obligations, proof.steps);
```

Margins here are basis points: `850` means 8.5%. Store exact signed i64
values as decimal strings. `impact` reports only changed decisions, indexed
from zero in the supplied request batch. `preview` returns the candidate
diff, audit and flips without advancing the live revision. Requests are
optional for `preview`. An invalid candidate can yield findings with no
flips; that is not evidence of a safe change.

Matching rules are evaluated in descending priority, then by ID. Priority
does **not** override a `forbid`. Any matching forbid denies the request;
otherwise a matching `require_approval` returns sorted obligations, even if
there is no permit. Only a matching `permit` without those restrictions can
allow a request. The default is deny. `when` is a conjunction; `[]` is true.
Use `*` for any principal or action, and `{ kind: "blank" }` for any ordinary
enum resource. That wildcard never authorizes a secret.

### Preserve a failed formula

Pass the original Link scalar, not a substitute zero or a string containing
the error. The decision below is `deny` with reason `ErroredInput`; `errors`
retains `sheet_margin` and the `#DIV/0!` tag.

```ts
const broken: Request = {
  ...quote, context: [{ name: "sheet_margin", value: { kind: "errorCode", value: "#DIV/0!" } }],
};
const denied = policy.trace({ state, request: broken });
console.log(denied.decision, denied.reason, denied.errors);
```

Each request supplies every declared attribute exactly once. The supported
attribute types are `i64`, `bool`, `text`, `enum_ref` (with an `enumName`)
and `secret_ref`. Link's six tags (`blank`, `text`, `bool`, `floatBits`,
`i64Decimal`, `errorCode`) stay distinct; a `floatBits` value is not an i64.
An unknown or deprecated enum member is not a string fallback. For example,
`org.Role::VP_Sale` in a rule fails with `UnknownEnumMember`.

### Govern an opaque key

Allow a VP to use a named sandbox key, not the production key with the same
name. All requests use the same vocabulary, so the context still includes
the margin. No key material enters the engine.

```ts
const key = { kind: "secret_ref", key: "sales_export", scope: "sandbox" } as const;
const useKey: Request = {
  ...quote, principal: "org.Role::VP_Sales", action: "sales.Action::use_key", resource: key,
};
const { state: scoped } = policy.apply({
  state, baseTx: state.tx, ctx,
  edits: [{ op: "putRule", rule: {
    id: "sandbox_export", effect: "permit", principalMatch: useKey.principal,
    actionMatch: useKey.action, resourceMatch: key, when: [],
  } }],
});
console.log(policy.trace({ state: scoped, request: useKey }).decision); // allow
const production = { ...useKey, resource: { ...key, scope: "production" } };
console.log(policy.trace({ state: scoped, request: production }).decision); // deny
```

## Store and replay policy revisions

```ts
import { compileBuild, MemoryStorage } from "@mayotray/host";
import { createDurablePolicy } from "@mayotray/policy";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";

const wasm = compileBuild(loadPolicyWasm());
const store = {
  doc: "approvals", actor: "fixture", requireBuild: true,
  brain: createBrain({ wasm: loadBrainWasm() }),
  storage: new MemoryStorage(), authorize: () => true, sampleContext: () => ctx,
};
const live = createDurablePolicy({ wasm, store });
await live.create({ requestId: "init" });
const start = await live.pin();
await live.apply({ requestId: "rules", baseTx: start.tx, edits: [...initial, ...edits] });
const end = await live.pin();
const slice = await live.slice(start.tx, end.tx, end);
const detached = createDurablePolicy({
  wasm, store: { ...store, storage: new MemoryStorage(), authorize: () => false },
});
const replay = await detached.reexecute(slice, { start, end });
console.log(replay.grade, policy.trace({ state: replay.state, request: quote }));
```

The example uses `@mayotray/brain`; any compatible
port works. The in-memory store and unconditional authorization are for the
fixture only. Use `compileBuild` with trusted bytes and set `requireBuild`
to record measured builds. The wrapper forwards `store.archive` and
`store.resolveKit`. A resolver can return `createPolicyKit({ wasm:
compileBuild(trustedBytes) })` for a requested digest. Verify independently
trusted pins for detached replay. Seal and read back history before
compaction.

Use `snapshot`, `inspect`, `audit`, `trace`, `impact` and `preview` with
`{ at }` for historical reads. `branchAt` and `withEdits` preserve the
transaction sequence without committing. `revertTo` adds a new revision.
Keep canonical snapshots returned by the engine, including materialized
defaults. The durable adapter stores metadata, the vocabulary and one row
per rule. Use `removeRule` to delete an ID and `putRule` to replace it.

After computing the policy revision, send `diff.changedInputs` and
`diff.recomputedDependents` to Link. The named selectors use namespace
`mayotray.policy` and keys `vocabulary`, `rule/<id>` and `decision`. A
decision change means to evaluate again for the specific request; the
request and decision are not part of the revertible policy snapshot.
Keep Link cursors separate. Persist both revisions, request ID and mapping
version, check the settled Cut and append a Use Log record before publication.

## Package and limits

The browser-clean root takes bytes or a compiled `WebAssembly.Module`.
Only `@mayotray/policy/node` reads the packaged binary. Serve
`@mayotray/policy/wasm/mayotray_policy.wasm` explicitly in a browser or
worker; `policyWasmUrl` is its package-relative URL. Tool descriptions
are plain data at `@mayotray/policy/tools.json`.

Use 1–96 ASCII letters, digits or `._-` for IDs, names, keys and scopes.
Text is bounded to 1,024 UTF-8 bytes. A vocabulary supports 32 enums of
128 members each and 64 attributes. A policy holds 128 rules with up to
16 predicates and 8 obligations each. Quorums range from 1 to 65,535.
Batch at most 129 edits or 128 requests at a time.

For a Blood 0.0.25 consumer once `v0.1.0` is published, or substitute an
accessible pinned commit:

```sh
blood pkg add --path blood/mayotray_policy --name mayotray.policy github:mayotray/mayotray@v0.1.0
blood pkg fetch && blood check
```

## Trust Boundary

The engine checks the supplied vocabulary and rules and computes a
deterministic decision and witnesses. It cannot authenticate a principal,
verify the source of a margin, collect a VP's approval or resolve a secret.
The host owns identity, authorization, approval evidence, trusted build and
commit pins, storage durability, transport and enforcement. Do not release
an action on an error, a `deny` or an unsatisfied approval. Resolve a
permitted handle only inside the authorized host. Never pass secret bytes
as an attribute, identifier or log entry.

From the workspace, run `pnpm build`, `pnpm --filter @mayotray/policy test`
and `pnpm --filter @mayotray/policy test:packed`. The latter installs
tarballs offline with an empty cache and compares decisions, Link delivery,
commit digests and replay bytes on Node 24, Bun 1.4 and a browser-targeted
bundle without Node globals.
