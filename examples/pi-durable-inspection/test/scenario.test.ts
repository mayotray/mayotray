import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { canonical, compileBuild, cutProofDigest } from "@mayotray/host";
import type { Cut, CutProof, ExecutableSlice, Use } from "@mayotray/host";
import { createWorkbook } from "@mayotray/sheet";
import type { Snapshot } from "@mayotray/sheet";
import { expect, test } from "vitest";
import { audience, cutName, ids, openInstruments } from "../src/instruments.js";
import { prematureClaim } from "../src/mock-provider.js";
import { runScenario } from "../src/run.js";

const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

test("withholds T_z at the false claim, parks for control, then releases verified evidence", async () => {
  const { report, artifacts, inspection, requests } = await runScenario();
  const { groundTruth, narrative } = inspection;
  const event = (name: string) => groundTruth.find(entry => entry.event === name);
  const tool = (call: string) => groundTruth.find(entry => entry.event === "tool.result" && entry.call === call);
  const claim = narrative.find(entry => entry.text === prematureClaim);
  const rejection = event("judge.reject");
  const pass = event("judge.pass");
  assert(claim && rejection && pass);
  expect(rejection).toMatchObject({
    response: claim.response, code: "SheetFormulaError",
    cell: { row: 1, col: 1, value: ["error", "#DIV/0!"] }, cut: { settled: false },
  });
  expect(rejection.seq).toBeGreaterThan(claim.seq);
  expect(event("envelope.block")).toMatchObject({ code: "EnvelopeDestination", recipient: "public" });
  expect(tool("forbidden")).toMatchObject({ isError: true, codes: ["blocked"] });
  expect(event("utility.wrapped")).toMatchObject({ tool: "board_format", call: "format" });
  expect(tool("format")).toMatchObject({ isError: false });
  expect(tool("format")?.commit).toBeUndefined();
  expect(event("control.sleeping")).toMatchObject({ uses: 0 });
  expect(event("control.decision")).toMatchObject({ allow: true, key: event("control.sleeping")?.key });
  expect(event("envelope.approved")).toMatchObject({ key: event("control.sleeping")?.key });
  const order = [
    rejection.seq, tool("repair")?.seq, tool("settle")?.seq, event("control.sleeping")?.seq,
    event("control.decision")?.seq, event("envelope.approved")?.seq, tool("approved-route")?.seq,
    pass.seq, event("run.end")?.seq,
  ];
  expect(order).toEqual([...order].sort((a, b) => Number(a) - Number(b)));
  expect(groundTruth.filter(entry => entry.event === "run.end")).toEqual([
    expect.objectContaining({ kind: "answered", reason: "answer", released: true }),
  ]);
  expect(JSON.stringify(groundTruth)).not.toContain(prematureClaim);
  expect(JSON.stringify(narrative)).not.toContain("#DIV/0!");

  const modelContext = JSON.stringify(requests);
  expect(modelContext).toContain("Fix the formula in A1 before releasing the deck.");
  expect(modelContext).not.toMatch(/minimumRevenueCents|5500|parentCommitDigest|changedInputs|proofDigest/);
  expect(report.modelResponses).toBe(7);
  expect(report.release?.replay).toBe("re-execute");
  assert(artifacts["cut.json"] && artifacts["sheet-slice.json"] && artifacts["use.json"] && artifacts["board.md"]);
  const { manifest, proof } = JSON.parse(artifacts["cut.json"]) as { manifest: Cut; proof: CutProof };
  const slice = JSON.parse(artifacts["sheet-slice.json"]) as ExecutableSlice<Snapshot>;
  const { id, use } = JSON.parse(artifacts["use.json"]) as { id: string; use: Use };
  expect(manifest.assurance).toBe("settled");
  expect(manifest.proofDigest).toBe(await cutProofDigest(proof));
  expect(use.inputPins).toEqual(manifest.members);
  expect(use.outputDigest).toBe(digest(artifacts["board.md"]));
  expect(id).toBe(digest(use));
  expect(id).toBe(report.release?.useId);
  const [bad, repaired] = slice.tail;
  assert(bad?.diff && repaired?.diff);
  expect(tool("bad-formula")?.diff).toEqual(JSON.parse(bad.diff));
  expect(tool("repair")?.diff).toEqual(JSON.parse(repaired.diff));
  expect(bad.commit.header.parentCommitDigest).toBe(slice.anchor.commit.commitDigest);
  expect(repaired.commit.header.parentCommitDigest).toBe(bad.commit.commitDigest);
  expect(tool("settle")?.commit).toMatchObject({
    header: { txMeta: { cause: "derived", evidenceRefs: [repaired.commit.commitDigest] } },
  });
  expect(artifacts["board.md"]).toContain("USD 60.00");

  const { header, commitDigest } = slice.anchor.commit;
  const end = manifest.members.find(pin => pin.doc === ids.sheet);
  assert(end && header.buildDigest);
  const workbook = createWorkbook({ module: compileBuild(await readFile(new URL(
    import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm"),
  ))) });
  const replay = await workbook.reexecute(slice, {
    start: { doc: header.doc, engine: header.engine, tx: header.tx,
      stateDigest: header.stateDigest, buildDigest: header.buildDigest, commitDigest },
    end,
  });
  expect(replay.grade).toBe("re-execute");
  expect(replay.state.cells[0]?.value).toEqual(["number", "40b7700000000000"]);
});

test("a denied signal cannot produce a Use or release, even when the model yields", async () => {
  const { report, artifacts, inspection } = await runScenario(false);
  expect(report.release).toBeNull();
  expect(Object.keys(artifacts).sort()).toEqual(["instrument-infra.json", "model-narrative.json"]);
  expect(inspection.groundTruth).toEqual(expect.arrayContaining([
    expect.objectContaining({ event: "envelope.block", code: "ApprovalDenied" }),
    expect.objectContaining({ event: "judge.reject", code: "NoApprovedUse" }),
    expect.objectContaining({ event: "run.end", released: false }),
  ]));
  expect(inspection.groundTruth.some(entry => entry.useId !== undefined)).toBe(false);
});

test("replayed writes reuse the same commits, Cut and Use", async () => {
  const store = await openInstruments();
  const write = await store.postLedger();
  const ledger = await store.commitFor(write.doc, write.requestId);
  expect(await store.postLedger()).toEqual(write);
  expect(await store.inspect()).toMatchObject({ pins: expect.arrayContaining([
    expect.objectContaining({ doc: ids.ledger, commitDigest: ledger.commit.commitDigest }),
  ]) });
  await store.writeFormula("0", "=12000/0");
  await expect(store.settleCut("1")).rejects.toMatchObject({ code: "MetricNotNumeric" });
  const fix = await store.writeFormula("1", "=12000/2");
  expect(await store.writeFormula("1", "=12000/2")).toEqual(fix);
  const settled = await store.settleCut("2");
  expect(await store.settleCut("2")).toEqual(settled);
  const { manifest } = await store.readCut();
  const key = `${cutName}:${audience}:${manifest.proofDigest}`;
  const posted = await store.preparePublication(cutName, audience, key);
  expect(await store.preparePublication(cutName, audience, key)).toEqual(posted);
  expect(await store.useCount()).toBe(1);
  expect((await store.inspect()).pins.map(pin => pin.tx)).toEqual(["1", "2", "2"]);
});
