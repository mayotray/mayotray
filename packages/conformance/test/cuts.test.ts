import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { canonical, CutCatalog, cutProofDigest, loadEngine, type Cut, type CutProof, type CutStorage } from "@mayotray/host";
import { sha256 } from "./digest.js";

const module = new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/link/wasm/link.wasm"))));
const link = loadEngine(module);
const source = {
  doc: "books", tx: "4", engine: "mayotray.ledger/1", stateDigest: "1".repeat(64),
  commitDigest: "2".repeat(64), buildDigest: "3".repeat(64),
};
const target = {
  doc: "model", tx: "8", engine: "mayotray.sheet/1", stateDigest: "4".repeat(64),
  commitDigest: "5".repeat(64), buildDigest: "6".repeat(64),
};
const pins = [source, target];
const revision = ({ tx, stateDigest: digest, engine }: typeof source) => ({ tx, digest, engine });

function call(op: string, input: object) {
  const reply = link.run({ v: 1, op, ...input });
  if (!reply.ok) throw new Error(reply.code);
  return reply.value;
}

function delivered() {
  const state = call("link.add", {
    state: call("link.init", {}),
    link: {
      id: "cash", enabled: true, mode: "push", transform: "minor-units-v1",
      source: { doc: source.doc, element: { named: { namespace: "mayotray.ledger", key: "balance/cash" } } },
      target: { doc: target.doc, element: { sheetCell: { sheetId: 1, row: 1, col: 1 } } },
    },
  });
  return call("link.recordDelivery", {
    state, linkId: "cash", sourceRev: revision(source),
    outcome: { kind: "applied", targetTx: target.tx, targetRev: revision(target) },
  });
}

async function fixture(members = pins, state = delivered()) {
  const proof: CutProof = { members, state };
  const proofDigest = await cutProofDigest(proof);
  const loadProof = vi.fn(async (scope: string, digest: string) =>
    scope === "team" && digest === proofDigest ? proof : null);
  const catalog = new CutCatalog({ link: { module, loadProof } });
  const cut = { members, proofDigest, assurance: "settled" } as const;
  return { catalog, cut, proof, loadProof };
}

it("names one immutable local tag without Link and isolates scope/name pairs", async () => {
  const catalog = new CutCatalog();
  const cut = { members: [{ ...source }], assurance: "captured" } satisfies Cut;
  const pending = catalog.bind("a/b", "c", cut);
  cut.members[0]!.tx = "5";
  const digest = await pending;
  const saved = await catalog.resolve("a/b", "c");
  expect(saved.members).toEqual([source]);
  expect(sha256(canonical(saved))).toBe(digest);
  expect(await catalog.bind("a/b", "c", saved)).toBe(digest);
  saved.members[0]!.doc = "changed";
  await expect(catalog.bind("a/b", "c", cut)).rejects.toMatchObject({ code: "NameConflict" });
  await catalog.bind("a", "b/c", cut);
  expect((await catalog.resolve("a/b", "c")).members).toEqual([source]);
  expect(await catalog.resolve("a", "b/c")).toEqual(cut);
});

it("persists the complete source identity map with the cut and refuses a same-pin rebinding", async () => {
  const catalog = new CutCatalog();
  const cut = { members: pins, assurance: "captured" } as const;
  for (const sourceIdentities of [{ books: "a" }, { books: "a", other: "b" }, { books: "", model: "b" }]) {
    await expect(catalog.bind("team", "close", { ...cut, sourceIdentities })).rejects.toMatchObject({ code: "InvalidRequest" });
  }
  await expect(catalog.resolve("team", "close")).rejects.toMatchObject({ code: "UnknownTag" });
  const bound = { ...cut, sourceIdentities: { books: "a", model: "b" } };
  expect(await catalog.bind("team", "close", bound)).toBe(sha256(canonical(bound)));
  await expect(catalog.bind("team", "close", { ...bound, sourceIdentities: { books: "new", model: "b" } }))
    .rejects.toMatchObject({ code: "NameConflict" });
  expect(await catalog.resolve("team", "close")).toEqual(bound);
});

it("stores Unicode identity keys as values without changing legacy ASCII manifests", async () => {
  const ascii = { assurance: "captured", members: pins, sourceIdentities: { books: "a", model: "b" } } as const;
  const previous = canonical(ascii);
  const names = new Map([["ascii", previous]]);
  const catalog = new CutCatalog({ storage: {
    async get(_scope, name) { return names.get(name) ?? null; },
    async createOrGet(_scope, name, manifest) {
      if (!names.has(name)) names.set(name, manifest);
      return names.get(name)!;
    },
  } });
  expect(await catalog.resolve("team", "ascii")).toEqual(ascii);
  expect(await catalog.bind("team", "ascii", ascii)).toBe(sha256(previous));
  expect(names.get("ascii")).toBe(previous);

  const members = [{ ...source, doc: "東京" }, { ...target, doc: "café" }, { ...source, doc: "__proto__" }];
  const cut = { assurance: "captured", members, sourceIdentities: { 東京: "a", café: "b", ["__proto__"]: "c" } } as const;
  const digest = await catalog.bind("team", "unicode", cut);
  const stored = names.get("unicode")!;
  expect(JSON.parse(stored).sourceIdentities).toEqual([["__proto__", "c"], ["café", "b"], ["東京", "a"]]);
  const saved = await catalog.resolve("team", "unicode");
  expect(saved.sourceIdentities).toEqual(cut.sourceIdentities);
  expect(await catalog.bind("team", "unicode", saved)).toBe(digest);
  await expect(catalog.bind("team", "unicode", { ...cut, sourceIdentities: { ...cut.sourceIdentities, café: "new" } }))
    .rejects.toMatchObject({ code: "NameConflict" });
  names.set("duplicate", canonical({ assurance: "captured", members, sourceIdentities: [
    ["__proto__", "c"], ["café", "b"], ["café", "a"], ["東京", "a"],
  ] }));
  await expect(catalog.resolve("team", "duplicate")).rejects.toMatchObject({ code: "InvalidRequest" });
});

it("uses a single atomic manifest write for every member and survives a lost reply", async () => {
  const { cut, loadProof } = await fixture();
  let saved: string | null = null;
  const storage: CutStorage = {
    createOrGet: vi.fn(async (_scope, _name, manifest) => {
      if (saved !== null) return saved;
      saved = manifest;
      throw new Error("lost reply");
    }),
    get: vi.fn(async () => saved),
  };
  const open = () => new CutCatalog({ storage, link: { module, loadProof } });
  await expect(open().bind("team", "close", cut)).rejects.toThrow("lost reply");
  expect(storage.createOrGet).toHaveBeenCalledExactlyOnceWith("team", "close", canonical(cut));
  expect(storage.get).not.toHaveBeenCalled();
  expect(await open().bind("team", "close", { ...cut, members: pins.toReversed() })).toBe(sha256(canonical(cut)));
  await expect(open().bind("team", "close", { ...cut, assurance: "captured" })).rejects.toMatchObject({ code: "NameConflict" });
  expect(await open().resolve("team", "close")).toEqual(cut);
});

it("allows only one winner when distinct captured vectors race for the same name", async () => {
  const catalog = new CutCatalog();
  const cuts = [pins, [source, { ...target, tx: "9" }]].map(members => ({ members, assurance: "captured" } as const));
  const results = await Promise.allSettled(cuts.map(cut => catalog.bind("team", "close", cut)));
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(results).toContainEqual(expect.objectContaining({
    status: "rejected", reason: expect.objectContaining({ code: "NameConflict" }),
  }));
  expect(await catalog.resolve("team", "close")).toEqual(cuts[results.findIndex(result => result.status === "fulfilled")]);
});

it("runs the zero-import guest against both positions, refuses torn cuts and preserves blockers", async () => {
  expect(WebAssembly.Module.imports(module)).toEqual([]);
  const behind = await fixture([source, { ...target, tx: "7" }]);
  await expect(behind.catalog.bind("team", "close", behind.cut)).rejects.toMatchObject({
    code: "CutNotSettled", details: { blockers: [{ linkId: "cash", reason: "targetBehind" }] },
  });
  await expect(behind.catalog.resolve("team", "close")).rejects.toMatchObject({ code: "UnknownTag" });
  const captured = { ...behind.cut, assurance: "captured" } as const;
  await behind.catalog.bind("team", "close", captured);
  expect(await behind.catalog.resolve("team", "close")).toEqual(captured);
  for (const [members, reason] of [
    [[{ ...source, tx: "3" }, target], "sourceBehind"],
    [[source, { ...target, stateDigest: "0".repeat(64) }], "digestMismatch"],
    [[source], "missingTarget"],
  ] as const) {
    const { cut, catalog } = await fixture([...members]);
    await expect(catalog.bind("team", "torn", { ...cut, assurance: "captured" })).rejects.toMatchObject({
      code: "InconsistentCut", details: { blockers: [{ linkId: "cash", reason }] },
    });
  }
});

it("distinguishes unobserved work from a checked no-op, without advancing the target", async () => {
  const next = { ...source, tx: "5", stateDigest: "7".repeat(64), commitDigest: "8".repeat(64) };
  const before = await fixture([next, target]);
  await expect(before.catalog.bind("team", "close", before.cut)).rejects.toMatchObject({
    code: "CutNotSettled", details: { blockers: [{ linkId: "cash", reason: "unobserved" }] },
  });
  const observed = call("link.ackObserved", {
    state: before.proof.state, linkId: "cash", sourceRev: revision(next), changes: [], gap: false,
  });
  const { catalog, cut } = await fixture([next, target], observed);
  await catalog.bind("team", "close", cut);
  expect(await catalog.resolve("team", "close")).toEqual(cut);
});

it("requires trusted evidence for exactly the pinned commits, not a verdict or a reusable watermark", async () => {
  const { cut, catalog, proof } = await fixture();
  await expect(new CutCatalog().bind("team", "close", cut)).rejects.toMatchObject({ code: "MissingCutProof" });
  await expect(catalog.bind("other", "close", cut)).rejects.toMatchObject({ code: "MissingCutProof" });
  await expect(catalog.bind("team", "close", { members: pins, assurance: "settled" } as unknown as Cut))
    .rejects.toMatchObject({ code: "MissingCutProof" });
  for (const change of [
    { tx: "9" }, { engine: source.engine }, { buildDigest: source.buildDigest }, { commitDigest: source.commitDigest },
  ]) {
    await expect(catalog.bind("team", "close", { ...cut, members: [source, { ...target, ...change }] }))
      .rejects.toMatchObject({ code: "CutProofMismatch" });
  }
  await catalog.bind("team", "close", cut);
  proof.state = { settled: true, consistent: true, blockers: [] };
  await expect(catalog.resolve("team", "close")).rejects.toMatchObject({ code: "CutProofMismatch" });
  const forged = await fixture(pins, proof.state);
  await expect(forged.catalog.bind("team", "claim", forged.cut)).rejects.toThrow();
  await expect(forged.catalog.resolve("team", "claim")).rejects.toMatchObject({ code: "UnknownTag" });
});

it("rejects empty, ambiguous and malformed members even on unchecked captures", async () => {
  const catalog = new CutCatalog();
  for (const members of [[], [source, source], [{ ...source, tx: "04" }], [{ ...source, commitDigest: "x" }]]) {
    await expect(catalog.bind("team", "invalid", { members, assurance: "captured" }))
      .rejects.toMatchObject({ code: "InvalidRequest" });
  }
});
