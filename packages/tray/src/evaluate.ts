import type { CommitPin, Doc, Finding, FindingsReport, Revision, Tx } from "@mayotray/host";
import type { LinkClient, LinkSpec, Scalar } from "@mayotray/link";
import { TrayError } from "./error.js";
import { validFinding } from "./evidence.js";
import { codeOf } from "./failures.js";
import { bindingOf, decisionOf, mappingVersion, type Mapped, type PolicyResult } from "./overlay.js";
import type { Schedule } from "./schedule.js";
import { auditEngine, diagnostic } from "./status.js";
import type { CoordinatorSnapshot } from "./store.js";
import { mapScalar } from "./transforms.js";
import type { OpenedEngine } from "./types.js";

export type AuditCache = Map<Doc, { tx: Tx; report: FindingsReport }>;
export type Evaluator = { link: LinkClient; engine(doc: Doc): OpenedEngine };

const upstreamOf = (snapshot: CoordinatorSnapshot, spec: LinkSpec) => snapshot.registry.links.filter(upstream =>
  upstream.enabled && spec.id !== upstream.id && upstream.target.doc === spec.source.doc);

async function inbound(source: OpenedEngine, pin: CommitPin, snapshot: CoordinatorSnapshot, spec: LinkSpec, cache: AuditCache) {
  const { tx } = pin;
  let cached = cache.get(source.doc);
  if (cached?.tx !== tx) {
    cached = { tx, report: await auditEngine(source, tx) };
    cache.set(source.doc, cached);
  }
  const { findings, coverage } = cached.report;
  if (coverage.kind !== "complete") throw new TrayError("AuditIncomplete", { reason: coverage.reason });
  const list: Finding[] = findings.map(item => ({ ...item, origin: { kit: source.kind, doc: source.doc, tx } }));
  for (const upstream of upstreamOf(snapshot, spec)) {
    const decision = decisionOf(snapshot.overlay, upstream.id);
    const cursor = snapshot.registry.cursors.find(item => item.linkId === upstream.id);
    if (!decision && !cursor?.lastApplied) continue;
    if (!decision || decision.schema !== 1 || decision.mappingVersion !== mappingVersion ||
        decision.generation !== snapshot.incarnations.get(upstream.id) ||
        decision.policyVersion !== bindingOf(snapshot.overlay, upstream).policyVersion ||
        !Array.isArray(decision.findings) || !decision.findings.every(validFinding)) {
      list.push(diagnostic(upstream, "ExpectationUnchecked", pin));
      continue;
    }
    list.push(...decision.findings);
  }
  return list;
}

/**
 * Identifies what the stored decision of a settled link rests on, so an unchanged link is not evaluated again. Another link's
 * delivery to the same target moves only `targetRev`, which identifies the target's build and edits made outside Tray.
 */
export function inputsOf(snapshot: CoordinatorSnapshot, spec: LinkSpec, sourceRev: Revision,
  graph: Pick<Schedule, "heads" | "dependencies">) {
  return {
    generation: snapshot.incarnations.get(spec.id) ?? null, sourceRev,
    targetRev: graph.heads.get(spec.target.doc),
    decision: decisionOf(snapshot.overlay, spec.id) ?? null,
    retry: snapshot.registry.cursors.find(cursor => cursor.linkId === spec.id)?.retry ?? null,
    dependencies: graph.dependencies.filter(item => item.doc === spec.source.doc),
    upstream: upstreamOf(snapshot, spec).map(item => ({
      id: item.id, generation: snapshot.incarnations.get(item.id) ?? null,
      findings: decisionOf(snapshot.overlay, item.id)?.findings ?? null,
      applied: !!snapshot.registry.cursors.find(cursor => cursor.linkId === item.id)?.lastApplied,
    })),
  };
}

/** Evaluates the link's policy at the scheduled source head. */
export async function evaluate({ link, engine }: Evaluator, spec: LinkSpec, snapshot: CoordinatorSnapshot, graph: Schedule,
  cache: AuditCache, { sourcePin, mapped }: { sourcePin?: CommitPin; mapped?: Mapped | undefined } = {}): Promise<PolicyResult> {
  const { policy, policyVersion } = bindingOf(snapshot.overlay, spec);
  const source = engine(spec.source.doc);
  const target = engine(spec.target.doc);
  const sourceRev = graph.heads.get(source.doc)!;
  const targetBase = graph.heads.get(target.doc)!;
  const pin = sourcePin ?? await source.host.pin(sourceRev.tx);
  const scalar = mapped?.source ?? link.validateScalar(await source.readScalar(spec.source.element, sourceRev.tx));
  const sourceHints = mapped?.sourceHints ?? await source.targetHints?.(spec.source.element, sourceRev.tx) ?? {};
  const targetHints = mapped?.targetHints ?? await target.targetHints?.(spec.target.element, targetBase.tx) ?? {};
  if (targetHints.sourceDoc && targetHints.sourceDoc !== source.doc) throw new TrayError("StaleRevision");
  const inputs = await inbound(source, pin, snapshot, spec, cache);
  const request = {
    source: scalar, link: spec, dependencies: graph.dependencies,
    findings: inputs.map(({ origin: _, via: _via, ...local }) => local),
  };
  const { expectOutput, ...sourcePolicy } = policy;
  let decision = link.evaluatePolicy({ ...request, policy: sourcePolicy, output: scalar });
  let output: Scalar | undefined;
  let failure: PolicyResult["failure"];
  if (decision.action === "pass" || (decision.action === "hold" &&
      (!decision.findings.some(item => item.severity === "error") || expectOutput && policy.onError === "block"))) {
    try {
      output = mapped?.output ?? mapScalar(scalar, spec.transform, sourceHints, targetHints);
    } catch (error) {
      if (decision.action === "pass") {
        if (codeOf(error) !== "InvalidTransform") throw error;
        failure = "InvalidTransform";
      }
    }
    if (output && expectOutput && (decision.action === "pass" || policy.onError === "block")) {
      decision = link.evaluatePolicy({ ...request, policy, output });
    }
  }
  const findings = decision.findings.map((item, index) => {
    const parent = decision.sourceIndexes[index];
    const via = parent == null ? undefined : inputs[parent]?.via;
    if (via && via.length >= 32) throw new TrayError("ProvenanceLimit");
    return { ...item, origin: { kit: target.kind, doc: target.doc }, ...(via && { via }) };
  });
  return {
    schema: 1, generation: snapshot.incarnations.get(spec.id)!, policyVersion, mappingVersion,
    action: failure ? "block" : decision.action, good: !failure && decision.good, sourcePin: pin, source: scalar, sourceHints,
    ...(output && { output }), ...(failure && { failure }), targetHints, findings,
  };
}
