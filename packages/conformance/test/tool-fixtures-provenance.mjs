import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  canonical, compileBuild, createDurableHost, CutCatalog, cutProofDigest, HostError, MemoryStorage,
  OutcomeDag, restoreSlice, UseLog,
} from "@mayotray/host";
import { createLink, LinkRefusal } from "@mayotray/link";
import { createBrainPort, createSheetKit } from "@mayotray/sheet";

const bytes = specifier => readFileSync(new URL(import.meta.resolve(specifier)));
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const sheetCell = col => ({ sheetCell: { sheetId: 1, row: 1, col } });
const snapshot = state => ({ kind: "snapshot", snapshot: state });
const revision = ({ tx, stateDigest: digest, engine }) => ({ tx, digest, engine });
const member = ({ doc, tx, stateDigest: digest }) => ({ doc, tx, digest });
const hash = value => createHash("sha256").update(value).digest("hex");
const history = (pin, kind = "revision", id = pin.tx, proofRef = `proof/${pin.commitDigest}`) =>
  ({ kind: "history", document: pin.doc, at: { kind, id }, proofRef });

function page(rows, { limit, skip }) {
  const visible = rows.slice(skip, skip + limit);
  return { rows: visible, total: rows.length, omitted: rows.length - visible.length };
}

const set = (host, baseTx, col, input) => host.apply({
  requestId: `tx-${baseTx}-${col}`, baseTx, txMeta: { cause: "event" },
  edits: [{ op: "set", sheetId: 1, row: 1, col, input }],
});

let evidence;
function setup() {
  return evidence ??= buildEvidence();
}

async function buildEvidence() {
  const sheet = compileBuild(bytes("@mayotray/sheet/wasm/tier3_full.wasm"));
  const kit = createSheetKit(sheet);
  const { engine, tier } = kit.info();
  const storage = new MemoryStorage();
  const open = doc => createDurableHost({
    doc, kit, storage, engine, tier, brain: createBrainPort(sheet), build: "provenance-fixture",
    actor: "fixture", sampleContext: () => ctx, authorize: () => true, requireBuild: true,
  });
  const source = open("provenance/rates");
  const target = open("provenance/forecast");
  await source.create({ requestId: "create-rates" });
  await target.create({ requestId: "create-forecast" });
  const start = await source.pin();
  await set(source, start.tx, 1, "42");
  const delivered = await source.pin();
  await set(target, "0", 2, "42");
  const destination = await target.pin();
  await set(source, delivered.tx, 3, "7");
  const end = await source.pin();
  await source.fork({ at: delivered.tx, target: "provenance/alternate", requestId: "fork-rates" });
  const fork = await open("provenance/alternate").pin();
  const branch = await source.branchAt(revision(start));
  const branchHead = await branch.withEdits({
    ctx, edits: [{ op: "set", sheetId: 1, row: 1, col: 1, input: "55" }],
  });
  const bounds = { start, end };
  const slice = await source.slice(start.tx, end.tx, end);
  const { changes } = await source.changesSince({ tx: start.tx });
  const projectChanges = tx => {
    const { diff } = changes.find(change => change.tx === tx);
    return [...diff.changedInputs, ...diff.recomputedDependents].map(({ sheetId, row, col }) =>
      ({ element: { sheetCell: { sheetId, row, col } } }));
  };
  const overlapping = projectChanges(delivered.tx);
  const unrelated = projectChanges(end.tx);

  const module = compileBuild(bytes("@mayotray/link/wasm/link.wasm"));
  const link = createLink(module);
  const primary = {
    id: "a-rate", source: { doc: end.doc, element: sheetCell(1) },
    target: { doc: destination.doc, element: sheetCell(2) },
    enabled: true, mode: "push", transform: "raw-units",
  };
  const registry = link.add(link.init(), [
    primary,
    {
      ...primary, id: "b-range", enabled: false, mode: "pull",
      source: { doc: end.doc, element: { sheetRange: { sheetId: 1, r1: 1, c1: 1, r2: 1, c2: 2 } } },
    },
    {
      ...primary, id: "c-name", enabled: false, mode: "pull",
      source: { doc: end.doc, element: { sheetName: { name: "SHEET1" } } },
      target: { doc: destination.doc, element: { named: { namespace: "mayotray.sheet", key: "forecast" } } },
    },
  ]);
  const plan = link.plan({ state: registry, sourceDoc: end.doc, sourceRev: revision(delivered), changes: overlapping });
  const applied = link.recordDelivery({
    state: registry, linkId: primary.id, sourceRev: revision(delivered),
    outcome: {
      kind: "applied", targetTx: destination.tx, targetRev: revision(destination),
      requestId: plan.deliveries[0].requestId, mappingVersion: "raw-units-v1",
    },
  });
  const observation = { linkId: primary.id, sourceRev: revision(end), changes: unrelated };
  const acknowledged = link.ackObserved({ ...observation, state: applied });
  const pending = link.recordDelivery({
    state: applied, linkId: primary.id, sourceRev: revision(end),
    outcome: { kind: "deferred", reason: "Waiting for target" },
  });
  const cutPins = [destination, end];
  const proof = { members: cutPins, state: acknowledged };
  const proofDigest = await cutProofDigest(proof);
  const loadProof = async (scope, digest) => scope === "fixture" && digest === proofDigest ? proof : null;
  const cuts = new CutCatalog({ link: { module, loadProof } });
  const tagDigest = await cuts.bind("fixture", "opening", { assurance: "captured", members: [start] });
  const cutDigest = await cuts.bind("fixture", "settled", { assurance: "settled", proofDigest, members: cutPins });
  const cutSource = history(end, "cut", "settled", `cut-proof/${proofDigest}`);
  const tagSource = history(start, "tag", "opening", `cut/${tagDigest}`);
  const uses = new UseLog();
  const { consistent, settled } = link.checkCut({ state: acknowledged, members: cutPins.map(member) });
  const render = ({ inputPins }) => ({
    output: revision(inputPins[0]), builds: [destination.buildDigest], checks: { consistent, settled },
  });
  const firstUse = await uses.publish({ report: "forecast", inputPins: [destination, end] }, render);
  const published = await uses.publish({ supersedes: firstUse.id }, render);
  const outcomes = new OutcomeDag();
  const candidate = await outcomes.record({
    name: "forecast", inputCut: tagDigest, outputCut: cutDigest, score: 1, promoted: published.id,
  }, slice);
  const root = await outcomes.promote("selected", [candidate], candidate);
  return {
    kit, source, target, start, delivered, destination, end, fork, branch, branchHead, slice, bounds,
    link, registry, applied, acknowledged, pending, cuts, tagDigest, cutDigest, cutPins, cutSource,
    tagSource, loadProof, uses, published, outcomes, root, overlapping, observation,
  };
}

function executionInput(f, execution) {
  return {
    source: f.cutSource, sliceRef: `slice/${f.end.commitDigest}`, bounds: f.bounds, execution, limit: 256, skip: 0,
    ...(execution === "re-execute" && {
      builds: [{ buildDigest: f.end.buildDigest, wasmRef: `wasm/${f.end.buildDigest}` }],
    }),
  };
}

async function replay(f, input) {
  return input.execution === "re-execute"
    ? f.source.reexecute(f.slice, input.bounds)
    : restoreSlice(f.slice, input.bounds, f.kit);
}

async function verdict(kind, operation, identity = {}) {
  try {
    return { kind, ...identity, status: "verified", ...await operation() };
  } catch (error) {
    if (!(error instanceof HostError)) throw error;
    return { kind, ...identity, status: "refused", code: error.code };
  }
}

function useInputRows(id, use) {
  return [
    ...use.inputPins.map(pin => ({ kind: "use-input", useId: id, report: use.report, pin, outputDigest: use.outputDigest })),
    ...(use.supersedes === null ? [] : [{ kind: "use-supersedes", useId: id, priorUseId: use.supersedes }]),
  ];
}

function projectNetPatch(kit, before, after) {
  const byKey = state => new Map(kit.toRows(state).map(row => [canonical([row.relation, row.key]), row]));
  const left = byKey(before);
  const right = byKey(after);
  return [...new Set([...left.keys(), ...right.keys()])].sort().flatMap(id => {
    const old = left.get(id);
    const next = right.get(id);
    const { relation, key } = next ?? old;
    const before = old?.body ?? null;
    const after = next?.body ?? null;
    return before === after ? [] : [{ relation, key, before, after }];
  });
}

export const fixtures = {
  "mayotray.host.log": async () => {
    const f = await setup();
    const input = { source: f.cutSource, bounds: f.bounds, catalogRef: "catalog/fixture", limit: 16, skip: 0 };
    const window = await f.source.slice(f.start.tx, f.end.tx, f.end);
    await restoreSlice(window, input.bounds, f.kit);
    const rows = [
      ...[window.anchor.commit, ...window.tail.map(entry => entry.commit)].map(commit => ({ kind: "commit", commit })),
      { kind: "branch", name: "scenario", anchor: f.branch.anchor, head: f.branchHead.revision },
      { kind: "fork", name: "alternate", from: f.delivered, to: f.fork },
      { kind: "cut", scope: "fixture", name: "settled", digest: f.cutDigest, cut: await f.cuts.resolve("fixture", "settled") },
      { kind: "tag", scope: "fixture", name: "opening", digest: f.tagDigest, cut: await f.cuts.resolve("fixture", "opening") },
    ];
    const partial = { ...input, limit: 2, skip: 1 };
    return [input, partial].map(input => ({ input, output: { bounds: input.bounds, ...page(rows, input) } }));
  },
  "mayotray.host.diff": async () => {
    const f = await setup();
    const inputs = [
      { source: f.cutSource, from: f.tagSource, bounds: f.bounds, limit: 8, skip: 0 },
      { source: f.tagSource, from: f.cutSource, bounds: { start: f.end, end: f.start }, limit: 8, skip: 0 },
    ];
    return Promise.all(inputs.map(async input => {
      const { start, end } = input.bounds;
      const [before, after] = await Promise.all([f.source.read({ at: start.tx }), f.source.read({ at: end.tx })]);
      for (const pin of [start, end]) {
        if (canonical(await f.source.pin(pin.tx)) !== canonical(pin)) throw new Error("Fixture pin mismatch");
      }
      return { input, output: { bounds: input.bounds, ...page(projectNetPatch(f.kit, before.state, after.state), input) } };
    }));
  },
  "mayotray.host.replay": async () => {
    const f = await setup();
    return Promise.all(["restore", "re-execute"].map(async execution => {
      const input = executionInput(f, execution);
      const { grade, revision } = await replay(f, input);
      return { input, output: { grade, revision, assurance: grade === "re-execute" ? "exact" : "degraded" } };
    }));
  },
  "mayotray.host.verify": async () => {
    const f = await setup();
    const input = {
      ...executionInput(f, "re-execute"),
      cut: { scope: "fixture", name: "settled", cutDigest: f.cutDigest },
      uses: [{
        id: f.published.id, storeRef: "uses/fixture", pins: [f.destination, f.end],
        outputRef: `output/${f.published.use.outputDigest}`, outputEncoding: "canonical-json",
      }],
    };
    const rows = await Promise.all([
      verdict("slice", async () => {
        const { revision, grade } = await replay(f, input);
        return { revision, grade };
      }),
      verdict("cut", async () => {
        const cut = await f.cuts.resolve(input.cut.scope, input.cut.name);
        const cutDigest = hash(canonical(cut));
        if (cut.assurance !== "settled" || cutDigest !== input.cut.cutDigest) throw new HostError("CutProofMismatch");
        return { cutDigest, proofDigest: cut.proofDigest };
      }),
      ...input.uses.map(request => verdict("use", async () => {
        const use = await f.uses.get(request.id);
        if (canonical(use.inputPins) !== canonical(request.pins)) throw new HostError("PinMismatch");
        const outputDigest = hash(canonical(f.published.output));
        if (outputDigest !== use.outputDigest) throw new HostError("OutputMismatch");
        return { outputDigest };
      }, { id: request.id })),
    ]);
    const wrong = { ...executionInput(f, "restore"), bounds: { start: f.start, end: f.delivered } };
    const rejected = [await verdict("slice", async () => {
      const { revision, grade } = await replay(f, wrong);
      return { revision, grade };
    })];
    return [
      { input, output: { verified: rows.every(row => row.status === "verified"), ...page(rows, input) } },
      { input: wrong, output: { verified: rejected.every(row => row.status === "verified"), ...page(rejected, wrong) } },
    ];
  },
  "mayotray.host.lineage": async () => {
    const f = await setup();
    const input = {
      source: history(f.delivered), linkRegistryRef: "registry/delivered",
      use: { id: f.published.id, storeRef: "uses/fixture" },
      outcome: { root: f.root, storeRef: "outcomes/fixture" },
      limit: 256, skip: 0,
    };
    const { revision } = await f.source.read({ at: f.delivered.tx });
    const links = f.link.linksFrom(f.applied, f.delivered.doc);
    const bindings = links.flatMap(link => {
      const applied = f.applied.cursors.find(cursor => cursor.linkId === link.id)?.lastApplied;
      return applied && canonical(applied.sourceRev) === canonical(revision)
        ? [{ kind: "binding", linkId: link.id, source: link.source, target: link.target, ...applied }]
        : [];
    });
    const use = await f.uses.get(input.use.id);
    const { path, node } = await f.outcomes.lineage(input.outcome.root);
    const rows = [
      ...bindings,
      ...useInputRows(input.use.id, use),
      ...path.slice(1).map((child, index) => ({ kind: "outcome-choice", parent: path[index], child })),
      { kind: "outcome-result", id: path.at(-1), node },
    ];
    return [{ input, output: { revision, ...page(rows, input) } }];
  },
  "mayotray.link.plan": async () => {
    const f = await setup();
    return [false, true].map(gap => {
      const input = {
        source: snapshot(f.registry), sourceDoc: f.delivered.doc, sourceRev: revision(f.delivered),
        changes: f.overlapping, gap, limit: 1, skip: 0,
      };
      const { source, limit, skip, ...args } = input;
      const { deliveries, ...identity } = f.link.plan({ state: source.snapshot, ...args });
      return { input, output: { ...identity, ...page(deliveries, { limit, skip }) } };
    });
  },
  "mayotray.link.checkCut": async () => {
    const f = await setup();
    return [f.pending, f.acknowledged].map(state => {
      const input = { source: snapshot(state), members: f.cutPins.map(member), limit: 2, skip: 0 };
      const { blockers, ...status } = f.link.checkCut({ state, members: input.members });
      return { input, output: { ...status, ...page(blockers, input) } };
    });
  },
  "mayotray.link.linksFrom": async () => {
    const f = await setup();
    const input = { source: snapshot(f.registry), doc: f.end.doc, limit: 1, skip: 1 };
    return [{ input, output: page(f.link.linksFrom(input.source.snapshot, input.doc), input) }];
  },
  "mayotray.link.linksTo": async () => {
    const f = await setup();
    const settled = await f.cuts.resolve("fixture", "settled");
    const input = {
      source: { ...f.cutSource, document: "provenance/link", proofRef: `cut-proof/${settled.proofDigest}` },
      doc: f.destination.doc, limit: 256, skip: 0,
    };
    const { state } = await f.loadProof("fixture", settled.proofDigest);
    return [{ input, output: page(f.link.linksTo(state, input.doc), input) }];
  },
  "mayotray.link.staleTargets": async () => {
    const f = await setup();
    return [f.pending, f.acknowledged].map(state => {
      const input = { source: snapshot(state), sourceHeads: [{ doc: f.end.doc, revision: revision(f.end) }], limit: 256, skip: 0 };
      return { input, output: page(f.link.staleTargets(state, input.sourceHeads), input) };
    });
  },
  "mayotray.link.ackObserved": async () => {
    const f = await setup();
    return [f.observation, { ...f.observation, gap: true }].map(observation => {
      const input = { source: snapshot(f.applied), ...observation, limit: 256, skip: 0 };
      try {
        return { input, output: f.link.ackObserved({ state: input.source.snapshot, ...observation }) };
      } catch (error) {
        if (!(error instanceof LinkRefusal)) throw error;
        return { input, output: { kind: "refused", code: error.code } };
      }
    });
  },
};
