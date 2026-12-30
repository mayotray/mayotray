import { canonical, compileBuild } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { createWorkbook } from "@mayotray/sheet";
import { createXlsxCodec } from "@mayotray/sheet/xlsx";

export async function runPublicPackageChecks({ sheet, xlsx, link }) {
  const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const book = createWorkbook({ module: compileBuild(sheet), sampleContext: () => ctx, requireBuild: true });
  await book.create({ requestId: "new" });
  await book.apply({
    requestId: "write", baseTx: "0", edits: [
      { op: "set", sheetId: 1, row: 1, col: 1, input: "2" },
      { op: "set", sheetId: 1, row: 1, col: 2, input: "=A1*2" },
    ],
  });
  const { revision, state } = await book.snapshot();
  const codec = createXlsxCodec(xlsx);
  const bytes = new Uint8Array(codec.export(state));
  const imported = codec.import(bytes, ctx);
  if (canonical(imported) !== canonical({ snapshot: state, staleFormulaCells: [] }) ||
      !state.cells.some(cell => cell.input === "=A1*2" && cell.value[1] === "4010000000000000")) {
    throw new Error("Packaged XLSX round trip lost the formula or its value");
  }

  const links = createLink(link);
  const named = key => ({ named: { namespace: "packed", key } });
  let registry = links.add(links.init(), {
    id: "a-b", source: { doc: "a", element: named("tracked") }, target: { doc: "b", element: named("mirror") },
    enabled: true, mode: "push", transform: "",
  });
  const anchor = await book.pin("0");
  const sourceRev = { tx: anchor.tx, engine: anchor.engine, digest: anchor.stateDigest };
  registry = links.recordDelivery({
    state: registry, linkId: "a-b", sourceRev, outcome: { kind: "applied", targetTx: "0", targetRev: sourceRev },
  });
  const unchanged = links.recordDeliveries({
    state: registry, deliveries: [
      { linkId: "a-b", sourceRev: revision, outcome: { kind: "unchanged", targetTx: "0", targetRev: sourceRev } },
    ],
  });
  registry = links.ackObserved({ state: registry, linkId: "a-b", sourceRev: revision, changes: [{ element: named("other") }] });
  if (canonical(unchanged) !== canonical(registry)) throw new Error("Unchanged delivery lost provenance or coverage");
  const check = links.checkCut({
    state: registry,
    members: [{ doc: "a", tx: revision.tx, digest: revision.digest }, { doc: "b", tx: "0", digest: anchor.stateDigest }],
  });
  if (!check.settled || registry.cursors[0]?.observedThrough?.digest !== revision.digest) {
    throw new Error("Packaged Link did not settle the cut after the observation");
  }
  return { bytes, check, registry };
}
