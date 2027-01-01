import { canonical, compileBuild, createWasmBrainPort, MemoryStorage, UseLog } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { createDurablePolicy } from "@mayotray/policy";
import type { Edit, Request, Rule } from "@mayotray/policy";
import { createWorkbook } from "@mayotray/sheet";

export const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
export const quote: Request = {
  principal: "org.Role::Rep", action: "sales.Action::approve_quote",
  resource: { kind: "enum_ref", value: "sales.Resource::Quote" },
  context: [{ name: "sheet_margin", value: { kind: "i64Decimal", value: "850" } }],
};
const permit: Rule = {
  id: "quote", effect: "permit", principalMatch: quote.principal, actionMatch: quote.action,
  resourceMatch: quote.resource, when: [],
};
const key = { kind: "secret_ref", scope: "sandbox", key: "sales_export" } as const;
export const initial: Edit[] = [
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
  { op: "putRule", rule: {
    ...permit, id: "export", principalMatch: "org.Role::VP_Sales", actionMatch: "sales.Action::use_key", resourceMatch: key,
  } },
];
export const approval: Edit = { op: "putRule", rule: {
  ...permit, id: "low_margin", effect: "require_approval",
  when: [{ attribute: "sheet_margin", op: "lt", value: { kind: "i64Decimal", value: "1000" } }],
  obligations: [{ kind: "approval", role: "org.Role::VP_Sales", quorum: 1 }],
} };

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export async function runQuote(bytes: Record<"policy" | "sheet" | "link", BufferSource>) {
  const wasm = compileBuild(bytes.policy);
  const module = compileBuild(bytes.sheet);
  const link = createLink(bytes.link);
  const storage = new MemoryStorage();
  const options = {
    actor: "reviewer", storage, brain: createWasmBrainPort(module), requireBuild: true,
    authorize: () => true, sampleContext: () => ctx, sampleRecordedAtMs: () => ctx.clockMs,
  };
  const store = { doc: "approvals", ...options };
  const policy = createDurablePolicy({ wasm, store });
  const sheet = createWorkbook({ module, doc: "quotes", ...options });
  await policy.create({ requestId: "init-policy" });
  await sheet.create({ requestId: "init-sheet" });
  const start = await policy.pin();
  await policy.apply({ requestId: "rules", baseTx: "0", edits: initial });
  const before = await policy.snapshot();
  const edits = [approval];
  const requests = [quote];
  const preview = await policy.preview({ ctx, edits, requests });
  const impact = await policy.impact({ ctx, edits, requests });
  assert(!preview.audit.findings.length && canonical(impact.flips) === canonical(preview.flips) &&
    canonical(impact.flips) === canonical([{ index: 0, before: "allow", after: "require_approval" }]), "Wrong quote impact");
  const branch = await policy.branchAt(before.revision);
  const candidate = await branch.withEdits({ ctx, edits });
  assert(canonical(before) === canonical(await policy.snapshot()), "Preview changed the live policy");
  await policy.apply({ requestId: "review", baseTx: before.revision.tx, edits });
  const end = await policy.pin();
  const snapshot = await policy.snapshot({ at: end.tx });
  assert(canonical(snapshot.revision) === canonical(candidate.revision), "Branch and commit differ");
  const trace = await policy.trace({ request: quote, at: end.tx });
  assert(trace.decision === "require_approval" && trace.obligations[0]?.role === "org.Role::VP_Sales", "Approval lost");
  const useKey = { ...quote, principal: "org.Role::VP_Sales", action: "sales.Action::use_key", resource: key };
  const sandbox = await policy.trace({ request: useKey });
  const production = await policy.trace({ request: { ...useKey, resource: { ...key, scope: "production" } } });
  assert(sandbox.decision === "allow" && production.decision === "deny", "Secret scope not enforced");

  const cell = { sheetId: 1, row: 1, col: 1 };
  const mappingVersion = "quote-v1";
  const subscription = {
    id: "approval-status", enabled: true, mode: "push" as const, transform: mappingVersion,
    source: { doc: store.doc, element: { named: { namespace: "mayotray.policy", key: "decision" } } },
    target: { doc: "quotes", element: { sheetCell: cell } },
  };
  let registry = link.add(link.init(), subscription);
  const sourceRev = snapshot.revision;
  const { changes } = await policy.changesSince({ tx: before.revision.tx });
  assert(canonical(changes[0]?.diff) === canonical(preview.diff), "Preview diff differs from the journal");
  const { deliveries } = link.plan({
    state: registry, sourceDoc: store.doc, sourceRev,
    changes: changes.flatMap(({ diff }) => [...diff.changedInputs, ...diff.recomputedDependents]),
  });
  const [delivery] = deliveries;
  assert(delivery && deliveries.length === 1, "No decision delivery");
  const { requestId } = delivery;
  const command = { requestId, baseTx: "0", edits: [{ op: "set" as const, ...cell, input: trace.decision }] };
  const receipt = await sheet.apply(command);
  assert(await sheet.apply(command) === receipt, "Delivery retry changed the target receipt");
  const targetRev = await sheet.head();
  registry = link.recordDelivery({
    state: registry, linkId: subscription.id, sourceRev,
    outcome: { kind: "applied", requestId, targetTx: targetRev.tx, targetRev, mappingVersion },
  });
  const inputPins = [end, await sheet.pin(targetRev.tx)];
  const cut = link.checkCut({
    state: registry, members: inputPins.map(({ doc, tx, stateDigest: digest }) => ({ doc, tx, digest })),
  });
  assert(cut.consistent && cut.settled, "Unsettled quote Cut");
  const published = await new UseLog().publish({ report: "quote-review", inputPins }, async () => ({
    output: await sheet.read({ at: targetRev.tx, ...cell, width: 1, height: 1 }),
    checks: { cut, mappingVersion, requestId }, builds: inputPins.map(pin => pin.buildDigest),
  }));
  const status = published.output.rows[0]?.[0];
  assert(status?.[0] === "text" && status[1] === "require_approval", "Lost the approval in transit");

  await sheet.apply({
    requestId: "margin", baseTx: targetRev.tx, edits: [{ op: "set", ...cell, col: 2, input: "=1/0" }],
  });
  const margin = await sheet.read({ ...cell, col: 2, width: 1, height: 1 });
  const error = margin.rows[0]?.[0];
  assert(error?.[0] === "error" && error[1] === "#DIV/0!", "Expected an errored Sheet margin");
  const value = link.validateScalar({ kind: "errorCode", value: error[1] });
  const context = [{ name: "sheet_margin", value }];
  const blocked = await policy.trace({ request: { ...quote, context } });
  assert(blocked.decision === "deny" && blocked.reason === "ErroredInput" &&
    canonical(blocked.errors) === canonical(context), "Errored margin was not preserved");

  const slice = await policy.slice(start.tx, end.tx, end);
  const detached = createDurablePolicy({
    wasm, store: { ...store, storage: new MemoryStorage(), authorize: () => false },
  });
  const replay = await detached.reexecute(slice, { start, end });
  assert(canonical(replay) === canonical({ grade: "re-execute", ...snapshot }), "Detached replay differs");
  return canonical({
    preview, impact, trace, sandbox, production, blocked, published, registry, snapshot, slice, replay,
    storage: new TextDecoder().decode(storage.exportBytes()),
  });
}
