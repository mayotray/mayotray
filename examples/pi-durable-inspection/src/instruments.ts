import { createBrain } from "@mayotray/brain";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createDurableDoc, docWasmUrl } from "@mayotray/doc";
import {
  buildDigest, canonical, compileBuild, CutCatalog, cutProofDigest, HostError,
  MemoryStorage, parseCanonical, UseLog,
} from "@mayotray/host";
import type { CommitPin, Ctx, CutProof, Use } from "@mayotray/host";
import { createDurableLedger, ledgerWasmUrl } from "@mayotray/ledger";
import { createLink, linkWasmUrl } from "@mayotray/link";
import { createWorkbook } from "@mayotray/sheet";
import type { Snapshot } from "@mayotray/sheet";

const scope = "board";
export const cutName = "board-final";
export const audience = "board";
export const ids = { ledger: "board/ledger", sheet: "board/workbook", deck: "board/deck" };
const address = { sheetId: 1, row: 1, col: 1 };
const sourceElement = { sheetCell: address };
const context: Ctx = { clockMs: "1796083200000", seed: "11", timeZone: "UTC", tzVersion: "2026e" };
const revision = ({ tx, stateDigest: digest, engine }: CommitPin) => ({ tx, digest, engine });
const metric = (state: Snapshot) => state.cells.find(cell =>
  cell.sheetId === address.sheetId && cell.row === address.row && cell.col === address.col);

async function load(url: URL | undefined) {
  assert(url, "Expected a packaged Wasm URL");
  const module = compileBuild(await readFile(url));
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const digest = await buildDigest(module);
  assert(digest);
  return { module, digest };
}

export async function openInstruments() {
  const [ledgerBuild, sheetBuild, docBuild, linkBuild, brainBuild] = await Promise.all([
    load(ledgerWasmUrl), load(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm"))),
    load(docWasmUrl), load(linkWasmUrl), load(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"))),
  ]);
  const storage = new MemoryStorage();
  const brain = createBrain({ wasm: brainBuild.module });
  const actor = "board-operator";
  const store = (doc: string) => ({
    doc, storage, brain, requireBuild: true, actor, sampleContext: () => context,
    sampleRecordedAtMs: () => context.clockMs,
    authorize: (request: { doc: string; actor: string }) => request.doc === doc && request.actor === actor,
  });
  const ledger = createDurableLedger({ wasm: ledgerBuild.module, store: store(ids.ledger) });
  const sheet = createWorkbook({ module: sheetBuild.module, ...store(ids.sheet), build: "board-sheet/1" });
  const deck = createDurableDoc({ wasm: docBuild.module, store: store(ids.deck) });
  const hosts = [ledger, sheet, deck] as const;
  for (const host of hosts) await host.create({ requestId: "init" });
  await deck.apply({
    baseTx: "0", requestId: "template", edits: [{
      op: "setTemplate", root: { title: "Board close", kind: "deck" },
      nodes: [{
        id: "summary", title: "Revenue", kind: "slide", blocks: [{
          id: "revenue", kind: "paragraph", rows: [[
            { kind: "literal", text: "Revenue per period: " },
            { kind: "slot", slot: {
              slotKey: "metric", expected: "currency_minor", format: "USD",
              fallback: { kind: "i64Decimal", value: "0" },
            } },
          ]],
        }],
      }],
    }],
  });

  const link = createLink(linkBuild.module);
  const mapping = "sheet-to-board/1";
  const initialLinks = link.add(link.init(), {
    id: "revenue", enabled: true, mode: "push", transform: mapping,
    source: { doc: ids.sheet, element: sourceElement },
    target: { doc: ids.deck, element: { named: { namespace: "mayotray.doc", key: "slot/metric" } } },
  });
  let links = initialLinks;
  const proofs = new Map<string, CutProof>();
  const cuts = new CutCatalog({
    link: { module: linkBuild.module, loadProof: async (owner, digest) =>
      owner === scope ? proofs.get(digest) ?? null : null },
  });
  const uses = new UseLog();
  const pins = () => Promise.all(hosts.map(host => host.pin()));
  const checkCut = (members: readonly CommitPin[]) => link.checkCut({
    state: links, members: members.map(({ doc, tx, stateDigest: digest }) => ({ doc, tx, digest })),
  });
  const readCut = async () => {
    const manifest = await cuts.resolve(scope, cutName);
    assert(manifest.assurance === "settled");
    const proof = proofs.get(manifest.proofDigest);
    assert(proof);
    return { name: cutName, manifest, proof };
  };

  async function postLedger() {
    await ledger.apply({
      baseTx: "0", requestId: "close-entry", edits: [
        { op: "createAccount", id: "cash", kind: "asset", currency: "USD" },
        { op: "createAccount", id: "sales", kind: "income", currency: "USD" },
        { op: "post", id: "revenue", date: "2026-12-01", lines: [
          { accountId: "cash", side: "debit", currency: "USD", amount: "12000" },
          { accountId: "sales", side: "credit", currency: "USD", amount: "12000" },
        ] },
      ],
    });
    return { doc: ids.ledger, requestId: "close-entry" };
  }

  async function writeFormula(baseTx: string, formula: string) {
    const requestId = `metric-at-${baseTx}`;
    await sheet.apply({ baseTx, requestId, edits: [{ op: "set", ...address, input: formula }] });
    return { doc: ids.sheet, requestId };
  }

  async function settleCut(sheetTx: string) {
    const source = await sheet.pin(sheetTx);
    if (source.tx !== (await sheet.pin()).tx) throw new HostError("StaleSource");
    const cell = metric((await sheet.snapshot({ at: sheetTx })).state);
    if (cell?.value[0] !== "number") throw new HostError("MetricNotNumeric", { value: cell?.value ?? null });
    const bits = new DataView(new ArrayBuffer(8));
    bits.setBigUint64(0, BigInt(`0x${cell.value[1]}`));
    const cents = bits.getFloat64(0);
    if (!Number.isSafeInteger(cents)) throw new HostError("MetricNotMinorUnits");
    const sourceRev = revision(source);
    const { deliveries: [delivery] } = link.plan({
      state: initialLinks, sourceDoc: ids.sheet, sourceRev, changes: [{ element: sourceElement }],
    });
    assert(delivery);
    await deck.apply({
      baseTx: "1", requestId: delivery.requestId,
      txMeta: { cause: "derived", evidenceRefs: [source.commitDigest], inputTags: { mapping } },
      edits: [{
        op: "bind", slot: {
          slotKey: "metric", sourceDoc: ids.sheet, sourceRev,
          value: link.validateScalar({ kind: "i64Decimal", value: String(cents) }),
        },
      }],
    });
    const receipt = await storage.receipt(ids.deck, delivery.requestId);
    assert(receipt);
    const target = await deck.pin(receipt.tx);
    links = link.recordDelivery({
      state: initialLinks, sourceRev, linkId: delivery.link.id,
      outcome: { kind: "applied", targetTx: target.tx, targetRev: revision(target), requestId: delivery.requestId, mappingVersion: mapping },
    });
    const members = await pins();
    const proof = { members, state: links };
    const proofDigest = await cutProofDigest(proof);
    proofs.set(proofDigest, proof);
    const digest = await cuts.bind(scope, cutName, { assurance: "settled", members, proofDigest });
    return { doc: ids.deck, requestId: delivery.requestId, cut: { digest, ...await readCut() } };
  }

  async function recordedUses() {
    const records: { id: string; use: Use }[] = [];
    for await (const { id, record } of uses.entries()) {
      if (record.schema === "mayotray.use/1") records.push({ id, use: record });
    }
    return records;
  }

  async function preparePublication(name: string, recipient: string, approvalKey: string) {
    if (name !== cutName || recipient !== audience) throw new HostError("EnvelopeDestination");
    const { manifest } = await readCut();
    const target = manifest.members.find(pin => pin.doc === ids.deck);
    assert(target);
    const checks = { cut: name, proofDigest: manifest.proofDigest, recipient, approvalKey };
    for (const existing of await recordedUses()) {
      if (canonical(existing.use.checks) === canonical(checks)) return existing;
    }
    const { id, use } = await uses.publish({ report: ids.deck, inputPins: manifest.members }, async () => ({
      output: await deck.renderMarkdown({ at: target.tx }),
      builds: [ledgerBuild.digest, sheetBuild.digest, docBuild.digest, linkBuild.digest, brainBuild.digest],
      checks,
    }));
    return { id, use };
  }

  async function commitFor(doc: string, requestId: string) {
    const receipt = await storage.receipt(doc, requestId);
    assert(receipt);
    const [entry] = await storage.range(doc, String(BigInt(receipt.tx) - 1n), receipt.tx);
    assert(entry?.commit && entry.diff !== null);
    return { requestId, commit: entry.commit, diff: parseCanonical(entry.diff), patch: entry.patch };
  }

  async function inspect() {
    const members = await pins();
    const [, source] = members;
    assert(source);
    return { pins: members, cell: metric((await sheet.snapshot({ at: source.tx })).state) ?? null, cut: checkCut(members) };
  }

  async function evidence() {
    const live = await inspect();
    const [, end, target] = live.pins;
    assert(end && target);
    const start = await sheet.pin("0");
    const slice = await sheet.slice(start.tx, end.tx, end);
    const replay = await sheet.reexecute(slice, { start, end });
    const trial = await ledger.trialBalance({ at: live.pins[0]!.tx });
    return {
      live, trial, slice, replay: { grade: replay.grade, cell: metric(replay.state) ?? null },
      publication: await recordedUses(),
      deck: await deck.renderResolvedAst({ at: target.tx }),
      markdown: await deck.renderMarkdown({ at: target.tx }),
    };
  }

  return {
    postLedger, writeFormula, settleCut, preparePublication,
    readCut, readUse: (id: string) => uses.get(id),
    useCount: async () => (await recordedUses()).length,
    commitFor, inspect, evidence,
  };
}

export type Instruments = Awaited<ReturnType<typeof openInstruments>>;
