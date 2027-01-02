import {
  canonical, healthOf, isCommitPin, isFindingsReport, sortFindings,
  type CommitPin, type Coverage, type Doc, type Finding, type FindingsReport, type Revision, type Subject,
} from "@mayotray/host";
import type { ElementRef, LinkClient, LinkCursor, LinkSpec, Scalar } from "@mayotray/link";
import { TrayError } from "./error.js";
import { validFinding, wireBytes } from "./evidence.js";
import { codeOf } from "./failures.js";
import { bindingOf, decisionOf, mappingVersion, type DeliveryDecision, type LastGood } from "./overlay.js";
import { findingBytes, type CoordinatorSnapshot, type TrayCoordinator } from "./store.js";
import type { OpenedEngine, PublicationProfile } from "./types.js";
import { floatFromBits, type TargetHints } from "./values.js";

export function revisionOfPin(pin: CommitPin): Revision {
  return { tx: pin.tx, digest: pin.stateDigest, engine: pin.engine };
}

export async function auditEngine(engine: OpenedEngine, tx: string): Promise<FindingsReport> {
  function incomplete(reason: string): FindingsReport {
    return { version: 1, coverage: { kind: "incomplete", reason }, findings: [] };
  }
  if (!engine.audit) return incomplete("AuditUnavailable");
  try {
    const report = await engine.audit(tx);
    return isFindingsReport(report, `mayotray.${engine.kind}`) ? report : incomplete("InvalidAudit");
  } catch (error) {
    return incomplete(codeOf(error) === "Forbidden" ? "Forbidden" : "AuditFailed");
  }
}

function subject(element: ElementRef): Subject {
  if (!("named" in element)) return element;
  const { namespace, key } = element.named;
  return { resource: { namespace, segments: ["slot", key.slice(5)] } };
}

export function diagnostic(spec: LinkSpec, code: "ExpectationUnchecked" | "ValueStale", pin: CommitPin): Finding {
  return {
    issuer: "mayotray.tray", code, causeKey: `${code}:${spec.id}`, detail: spec.id,
    severity: code === "ValueStale" ? "warning" : "error",
    subject: subject(spec.target.element), affectedSelectors: [spec.target.element],
    origin: { kit: "tray", doc: pin.doc, tx: pin.tx },
  };
}

function sameScalar(stored: Scalar, expected: Scalar, sheet: boolean) {
  if (sheet && stored.kind === "floatBits" && expected.kind === "i64Decimal") {
    const number = floatFromBits(stored.value);
    return Number.isInteger(number) && BigInt(number).toString() === expected.value;
  }
  return canonical(stored) === canonical(expected);
}

function precedes(pin: CommitPin, head: CommitPin) {
  return isCommitPin(pin) && pin.doc === head.doc && pin.engine === head.engine &&
    (BigInt(pin.tx) < BigInt(head.tx) || canonical(pin) === canonical(head));
}

function samePin(pin: CommitPin, head: CommitPin) {
  return precedes(pin, head) && pin.buildDigest === head.buildDigest;
}

export async function matchesOutput(spec: LinkSpec, engine: OpenedEngine, tx: string, scalar: Scalar, hints: TargetHints,
  sourceRev: Revision) {
  const actual = await engine.readScalar(spec.target.element, tx);
  if (!sameScalar(actual, scalar, engine.kind === "sheet")) return false;
  const current = await engine.targetHints?.(spec.target.element, tx) ?? {};
  const expected = engine.kind === "sheet" ? {} : { ...hints, sourceDoc: spec.source.doc, sourceRev };
  return canonical(current) === canonical(expected);
}

export async function retainsPin(engine: OpenedEngine, pin: CommitPin, cursor?: LinkCursor) {
  if (!isCommitPin(pin) || pin.doc !== engine.doc) return false;
  try {
    return canonical(await engine.host.pin(pin.tx)) === canonical(pin);
  } catch (error) {
    if (codeOf(error) !== "BelowFloor") throw error;
    const delivered = cursor?.lastApplied?.targetRev;
    return !!delivered && canonical(delivered) === canonical(revisionOfPin(pin));
  }
}

export async function retainsGood(spec: LinkSpec, engine: OpenedEngine, target: CommitPin, good: LastGood,
  cursor?: LinkCursor) {
  const last = cursor?.lastApplied;
  return !!last?.targetRev && last.mappingVersion === mappingVersion && !!good.hints &&
    isCommitPin(good.sourcePin) && good.sourcePin.doc === spec.source.doc && precedes(good.targetPin, target) &&
    (good.targetPin.buildDigest === target.buildDigest ||
      await retainsPin(engine, good.targetPin, cursor)) &&
    canonical(last.sourceRev) === canonical(revisionOfPin(good.sourcePin)) &&
    canonical(last.targetRev) === canonical(revisionOfPin(good.targetPin)) &&
    await matchesOutput(spec, engine, target.tx, good.scalar, good.hints, last.sourceRev);
}

async function verified(state: CoordinatorSnapshot, spec: LinkSpec, decision: DeliveryDecision, source: CommitPin,
  target: CommitPin, engine: OpenedEngine, cursor?: LinkCursor) {
  const binding = bindingOf(state.overlay, spec);
  const checked = decision.checkedAt ?? decision;
  if (decision.schema !== 1 || decision.mappingVersion !== mappingVersion ||
      decision.policyVersion !== binding.policyVersion || decision.generation !== state.incarnations.get(spec.id) ||
      !samePin(checked.sourcePin, source) || !samePin(checked.targetPin, target) ||
      !decision.source || !decision.sourceHints || !decision.targetHints || !Array.isArray(decision.findings) ||
      !decision.findings.every(item => validFinding(item) && item.origin.doc === target.doc &&
        item.via?.at(-1)?.linkId === spec.id && item.via.every(hop => state.incarnations.get(hop.linkId) === hop.generation))) {
    return false;
  }
  if (decision.action === "hold") {
    return !decision.good && !!decision.observedBadRev &&
      (!decision.lastGood || await retainsGood(spec, engine, target, decision.lastGood, cursor));
  }
  const last = cursor?.lastApplied;
  if (decision.action !== "pass") {
    return decision.action === "block" && (!!cursor?.retry || last?.sourceRev.tx === decision.sourcePin.tx);
  }
  if (!last?.targetRev || last.mappingVersion !== mappingVersion || !decision.output ||
      decision.good !== !decision.findings.some(item => item.severity === "error") ||
      canonical(last.sourceRev) !== canonical(revisionOfPin(decision.sourcePin)) ||
      canonical(last.targetRev) !== canonical(revisionOfPin(decision.targetPin))) return false;
  return matchesOutput(spec, engine, target.tx, decision.output, decision.targetHints, last.sourceRev);
}

function scopeOf(state: CoordinatorSnapshot, target?: Doc) {
  const docs = new Set(state.documents.map(record => record.doc));
  if (target === undefined) return docs;
  if (!docs.has(target)) throw new TrayError("UnknownDocument", { doc: target });
  const closure = new Set([target]);
  for (const doc of closure) {
    for (const link of state.registry.links) {
      if (link.enabled && link.target.doc === doc) closure.add(link.source.doc);
    }
  }
  return closure;
}

export async function inspect(coordinator: TrayCoordinator, link: LinkClient, engine: (doc: Doc) => OpenedEngine,
  actor: string, target?: Doc, profile: PublicationProfile = "strict") {
  if (profile !== "strict" && profile !== "allowWarnings") throw new TrayError("InvalidRequest");
  const state = coordinator.read();
  const scope = scopeOf(state, target);
  const links = state.registry.links.filter(item => item.enabled && scope.has(item.target.doc));
  const active = new Set(links.map(item => item.id));
  const cursors = state.registry.cursors.filter(cursor => active.has(cursor.linkId));
  const pins = new Map<Doc, CommitPin>();
  const coverage = new Map<Doc, Coverage>();
  const findings: Finding[] = [];
  let remaining = findingBytes - 2;
  function record(doc: Doc, item: Finding) {
    remaining -= wireBytes(item) + 1;
    if (remaining < 0) {
      coverage.set(doc, { kind: "truncated", reason: "TrayFindingBytes", bound: findingBytes });
      return false;
    }
    findings.push(item);
    return true;
  }
  for (const doc of [...scope].sort()) {
    try {
      pins.set(doc, await engine(doc).host.pin());
    } catch (error) {
      coverage.set(doc, { kind: "incomplete", reason: codeOf(error) === "Forbidden" ? "Forbidden" : "PinUnavailable" });
    }
  }
  const members = [...pins.values()].filter(pin => links.some(item => item.source.doc === pin.doc || item.target.doc === pin.doc));
  const cut = link.checkCut({
    state: { schema: 1, links, cursors },
    members: members.map(({ doc, tx, stateDigest }) => ({ doc, tx, digest: stateDigest })),
  });
  for (const [doc, pin] of pins) {
    const opened = engine(doc);
    const report = await auditEngine(opened, pin.tx);
    coverage.set(doc, report.coverage);
    for (const item of report.findings) {
      if (!record(doc, { ...item, origin: { kit: opened.kind, doc, tx: pin.tx } })) break;
    }
  }
  const withheld = (doc: Doc) => coverage.get(doc)?.kind !== "complete";
  const stale: string[] = [];
  for (const spec of links) {
    const from = pins.get(spec.source.doc);
    const to = pins.get(spec.target.doc);
    if (!from || !to || withheld(from.doc) || withheld(to.doc)) continue;
    const cursor = cursors.find(item => item.linkId === spec.id);
    const decision = decisionOf(state.overlay, spec.id);
    try {
      if (!decision && !cursor?.lastApplied && Object.hasOwn(state.overlay.bindings, spec.id)) continue;
      if (!decision || !await verified(state, spec, decision, from, to, engine(to.doc), cursor)) {
        record(to.doc, diagnostic(spec, "ExpectationUnchecked", to));
        continue;
      }
      for (const item of decision.findings) {
        if (item.via?.some(hop => withheld(hop.sourcePin.doc) || withheld(hop.targetPin.doc))) {
          record(to.doc, diagnostic(spec, "ExpectationUnchecked", to));
          break;
        }
        if (!record(to.doc, item)) break;
      }
      if (decision.action === "hold") {
        stale.push(spec.id);
        record(to.doc, diagnostic(spec, "ValueStale", to));
      }
    } catch {
      record(to.doc, diagnostic(spec, "ExpectationUnchecked", to));
    }
  }
  const initializing = target !== undefined ? [] : state.initializing.map(({ doc, kind }) => ({ doc, kind }));
  const pending = state.pending.filter(item => active.has(item.linkId)).map(row => {
    if (row.actor === actor && !withheld(row.sourceDoc) && !withheld(row.targetDoc) &&
        !row.policyResult?.findings.some(item => item.via?.some(hop => withheld(hop.sourcePin.doc)))) return row;
    const { policyResult: _, ...redacted } = row;
    return { ...redacted, command: "" };
  });
  const failed = state.failures.filter(item => active.has(item.linkId));
  const complete = [...coverage.values()].every(item => item.kind === "complete");
  const health = !complete || failed.some(item => item.deadLetter || item.class === "terminal") ||
    healthOf(findings) === "failed" ? "failed" as const
    : stale.length || failed.length || healthOf(findings) === "degraded" ? "degraded" as const : "ok" as const;
  const settled = !pending.length && !failed.length && !initializing.length &&
    cut.settled && cut.consistent && state.version === coordinator.version();
  const publishable = settled && !stale.length && (health === "ok" || (health === "degraded" && profile === "allowWarnings"));
  return {
    version: state.version, pins: [...pins.values()], coverage: Object.fromEntries(coverage),
    settled, initializing, pending, failed, cut, health, publishable, findings: sortFindings(findings), stale: stale.sort(),
  };
}
