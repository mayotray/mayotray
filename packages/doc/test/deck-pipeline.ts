import assert from "node:assert/strict";
import { createDurableDoc, DocError } from "@mayotray/doc";
import type { DocChange, DocSelectorKey, Edit, Part, Scalar } from "@mayotray/doc";
import { canonical, MemoryStorage } from "@mayotray/host";
import type { Ctx, Revision, Tx } from "@mayotray/host";
import { createDurableLedger } from "@mayotray/ledger";
import { createLink } from "@mayotray/link";
import type { Change, LinkSpec } from "@mayotray/link";
import { createBrainPort, createWorkbook } from "@mayotray/sheet";

const ctx: Ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const ids = Array.from({ length: 10 }, (_, i) => `investor-${i}`);
const sheetDoc = "brand-sheet", ledgerDoc = "general-ledger";
const mappingVersion = "investor-deck-v1";
const cell = (col: number) => ({ sheetId: 1, row: 1, col });
const set = (col: number, input: string) => ({ op: "set" as const, ...cell(col), input });
const change = (key: DocSelectorKey): DocChange => ({ element: { named: { namespace: "mayotray.doc", key } } });
const literal = (text: string): Part => ({ kind: "literal", text });
const links = [
  { key: "brand", source: { doc: sheetDoc, element: { sheetCell: cell(1) } }, slide: "cover", block: "logo" },
  { key: "status", source: { doc: sheetDoc, element: { sheetCell: cell(2) } }, slide: "cover", block: "status" },
  { key: "revenue", source: { doc: ledgerDoc, element: { named: { namespace: "mayotray.ledger", key: "balance/sales" } } },
    slide: "finance", block: "amount" },
] as const;
type Binding = typeof links[number];

function template(title: string): Edit {
  return {
    op: "setTemplate",
    root: { kind: "deck", title, theme: [{ key: "disclaimer", value: "Unaudited" }] },
    nodes: [
      { kind: "slide", id: "cover", title: "Highlights", blocks: [
        { kind: "asset_ref", id: "logo", rows: [[{ kind: "slot", slot: {
          slotKey: "brand", expected: "asset_uri", fallback: { kind: "text", value: "brand:default" },
        } }]] },
        { kind: "callout", id: "status", rows: [[{ kind: "slot", slot: {
          slotKey: "status", expected: "text", fallback: { kind: "text", value: "Pending" },
        } }]] },
      ] },
      { kind: "slide", id: "finance", title: "Close", blocks: [
        { kind: "table", id: "amount", rows: [[literal("Revenue")], [{ kind: "slot", slot: {
          slotKey: "revenue", expected: "currency_minor", format: "USD", fallback: { kind: "i64Decimal", value: "0" },
        } }]] },
        { kind: "paragraph", id: "note", rows: [[{ kind: "token", token: "disclaimer" }]] },
      ] },
    ],
  };
}

export async function runDeckPipeline(modules: Record<"doc" | "ledger" | "link" | "sheet", WebAssembly.Module>) {
  const brain = createBrainPort(modules.sheet);
  const link = createLink(modules.link);
  let storage = new MemoryStorage();
  const store = (doc: string) => ({
    doc, actor: "publisher", brain, storage, authorize: () => true,
    sampleContext: () => ctx, sampleRecordedAtMs: () => ctx.clockMs,
  });
  const open = (id: string) => createDurableDoc({ wasm: modules.doc, store: store(id) });
  const sheet = createWorkbook({ module: modules.sheet, ...store(sheetDoc) });
  const ledger = createDurableLedger({ wasm: modules.ledger, store: store(ledgerDoc) });
  const specs: LinkSpec[] = ids.flatMap(doc => links.map(({ key, source }) => ({
    id: `${key}-${doc}`, source, target: { doc, ...change(`slot/${key}`) }, enabled: true, mode: "push", transform: mappingVersion,
  })));
  let registry = link.add(link.init(), specs.toReversed());
  const transcript: unknown[] = [];
  await sheet.create({ requestId: "create" });
  await ledger.create({ requestId: "create" });
  for (const id of ids) {
    const deck = open(id);
    await deck.create({ requestId: "create" });
    await deck.apply({ requestId: "template", baseTx: "0", edits: [template(id)] });
  }

  async function deliver({ key, source: { doc: sourceDoc }, slide, block }: Binding, since: Tx, mode?: "blocked" | "resync") {
    let sourceRev: Revision, scalar: Scalar, changes: Change[];
    if (sourceDoc === sheetDoc) {
      sourceRev = await sheet.head();
      const { changes: journal } = await sheet.changesSince({ tx: since });
      changes = journal.flatMap(({ diff }) => [...diff.changedInputs, ...diff.recomputedDependents]
        .map(({ col, row, sheetId }) => ({ element: { sheetCell: { col, row, sheetId } } })));
      const result = await sheet.read({ at: sourceRev.tx, ...cell(key === "brand" ? 1 : 2), height: 1, width: 1 });
      const value = result.rows[0]![0]!;
      assert.ok(value[0] === "text" || value[0] === "error");
      scalar = value[0] === "text" ? { kind: "text", value: value[1] } : { kind: "errorCode", value: value[1] };
    } else {
      sourceRev = await ledger.head();
      const { changes: journal } = await ledger.changesSince({ tx: since });
      changes = journal.flatMap(({ diff }) => [...diff.changedInputs, ...diff.recomputedDependents]);
      const { balance } = await ledger.explainBalance({ at: sourceRev.tx, accountId: "sales" });
      scalar = { kind: "i64Decimal", value: balance };
    }
    const value = link.validateScalar(scalar);
    const plan = () => link.plan({ state: registry, sourceDoc, sourceRev, changes, gap: mode === "resync" });
    if (mode === "resync") assert.deepEqual(link.plan({ state: registry, sourceDoc, sourceRev, changes }).deliveries, []);
    const { deliveries } = plan();
    assert.deepEqual(deliveries.map(delivery => delivery.link.target.doc), ids);
    assert.deepEqual(plan().deliveries, deliveries);
    for (const { action, requestId, link: spec } of deliveries) {
      assert.equal(action, mode === "resync" ? "fullResync" : "deliver");
      assert.deepEqual(spec.target.element, change(`slot/${key}`).element);
      const deck = open(spec.target.doc);
      const before = await deck.snapshot();
      const command = {
        requestId, baseTx: before.revision.tx,
        edits: [{ op: "bind", slot: { slotKey: key, sourceDoc, sourceRev, value } } satisfies Edit],
      };
      if (mode === "blocked") {
        const prior = registry.cursors.find(cursor => cursor.linkId === spec.id)?.lastApplied;
        assert.deepEqual(value, { kind: "errorCode", value: "#DIV/0!" });
        const location = { blockId: block, nodeId: slide, slotKey: key };
        let refusal: unknown;
        await assert.rejects(deck.apply(command), (error: unknown) => {
          assert.ok(error instanceof DocError);
          assert.equal(error.code, "ErrorValueBlocked");
          assert.deepEqual(error.details, { errorCode: "#DIV/0!", location });
          refusal = { code: error.code, details: error.details };
          return true;
        });
        assert.deepEqual(await deck.snapshot(), before);
        assert.equal(await storage.receipt(spec.target.doc, requestId), null);
        registry = link.recordDelivery({ state: registry, linkId: spec.id, sourceRev,
          outcome: { kind: "deadLetter", reason: "ErrorValueBlocked" } });
        assert.deepEqual(registry.cursors.find(cursor => cursor.linkId === spec.id)?.lastApplied, prior);
        transcript.push({ requestId, refusal });
        continue;
      }
      const receipt = await deck.apply(command);
      assert.equal(await open(spec.target.doc).apply(command), receipt);
      const after = await deck.snapshot();
      const { revision: targetRev } = after;
      assert.equal(targetRev.tx, String(BigInt(before.revision.tx) + 1n));
      const { changes: journal } = await deck.changesSince({ tx: before.revision.tx });
      const expected = {
        v: 1, baseTx: before.revision.tx, tx: targetRev.tx, blocks: [block], slides: [slide], sections: [],
        changedInputs: [change(`slot/${key}`)], recomputedDependents: [change(`block/${block}`), change(`slide/${slide}`)],
      };
      assert.deepEqual(journal, [{ tx: targetRev.tx, diff: expected }]);
      assert.deepEqual(await deck.diffRevisions({ before: before.revision.tx, after: targetRev.tx }), expected);
      const [entry] = await storage.range(spec.target.doc, before.revision.tx, targetRev.tx);
      assert.deepEqual(entry?.patch.map(({ relation }) => relation), ["meta", "slot"]);
      const ast = await deck.renderResolvedAst({ at: targetRev.tx });
      const part = ast.nodes.find(node => node.id === slide)?.blocks.find(item => item.id === block)?.rows.at(-1)?.[0];
      assert.deepEqual(part?.provenance, { fallback: false, slotKey: key, sourceDoc, sourceRev });
      const markdown = await deck.renderMarkdown({ at: targetRev.tx });
      if (mode === "resync") assert.equal(markdown, await deck.renderMarkdown({ at: before.revision.tx }));
      registry = link.recordDelivery({ state: registry, linkId: spec.id, sourceRev,
        outcome: { kind: "applied", targetTx: targetRev.tx, targetRev, requestId, mappingVersion } });
      transcript.push({ sourceRev, targetRev, receipt, diff: expected, ast, markdown });
    }
    assert.deepEqual(plan().deliveries, []);
  }

  const [brand, status, revenue] = links;
  await sheet.apply({ requestId: "brand", baseTx: "0", edits: [set(1, "brand:logo_v1")] });
  await deliver(brand, "0");
  await sheet.apply({ requestId: "status", baseTx: "1", edits: [set(2, "Approved")] });
  await deliver(status, "1");
  const amount = "9007199254740993";
  await ledger.apply({ requestId: "sale", baseTx: "0", edits: [
    { op: "createAccount", id: "cash", kind: "asset", currency: "USD" },
    { op: "createAccount", id: "sales", kind: "income", currency: "USD" },
    { op: "post", id: "invoice", date: "2026-04-01", lines: [
      { accountId: "cash", side: "debit", currency: "USD", amount },
      { accountId: "sales", side: "credit", currency: "USD", amount },
    ] },
  ] });
  await deliver(revenue, "0");
  await sheet.apply({ requestId: "rebrand", baseTx: "2", edits: [set(1, "brand:logo_v2")] });
  await deliver(brand, "2");
  await sheet.apply({ requestId: "bad-formula", baseTx: "3", edits: [set(2, "=1/0")] });
  const published = storage.exportBytes();
  await deliver(status, "3", "blocked");
  assert.deepEqual(storage.exportBytes(), published);
  assert.equal(registry.cursors.filter(cursor => cursor.retry?.deadLetter).length, 10);
  await ledger.apply({ requestId: "refund", baseTx: "1", edits: [
    { op: "reverse", entryId: "invoice", id: "credit", date: "2026-04-02" },
  ] });
  await deliver(revenue, "1");
  await ledger.apply({ requestId: "new-unrelated-account", baseTx: "2", edits: [
    { op: "createAccount", id: "capital", kind: "equity", currency: "USD" },
  ] });
  await deliver(revenue, "2", "resync");

  const bytes = storage.exportBytes();
  storage = MemoryStorage.importBytes(bytes);
  assert.deepEqual(storage.exportBytes(), bytes);
  assert.deepEqual(link.validate(registry), { schema: 1 });
  for (const id of ids) {
    const deck = open(id);
    const prior = await deck.renderMarkdown({ at: "5" });
    assert.ok(prior.includes("![logo](brand:logo_v2)") && prior.includes("> Approved") && prior.includes("| USD 90071992547409.93 |"));
    assert.equal(await deck.renderMarkdown(), prior.replace("90071992547409.93", "0.00"));
    const ast = await deck.renderResolvedAst();
    assert.equal(ast.tx, "7");
    const [cover, finance] = ast.nodes;
    assert.equal(cover?.blocks[1]?.rows[0]?.[0]?.provenance?.sourceRev?.tx, "2");
    assert.deepEqual(finance?.blocks[1]?.rows[0]?.[0], { text: "Unaudited", token: "disclaimer" });
    assert.equal(finance?.blocks[0]?.rows[1]?.[0]?.provenance?.sourceRev?.tx, "3");
    assert.deepEqual(registry.cursors.find(cursor => cursor.linkId === `revenue-${id}`)?.lastApplied?.targetRev, await deck.head());
  }
  return canonical({ transcript, registry, storage: new TextDecoder().decode(bytes) });
}
