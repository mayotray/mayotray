import { HostError, fields, isDigest, isTx } from "./brain.js";
import { canonical, parseCanonical } from "./canonical.js";
import { compareText, sha256 } from "./history.js";
import { EngineError, loadEngine } from "./wasm.js";

import type { CommitPin } from "./types.js";

export type Cut = { members: readonly CommitPin[]; sourceIdentities?: Readonly<Record<string, string>> } & (
  | { assurance: "captured"; proofDigest?: string }
  | { assurance: "settled"; proofDigest: string }
);
export type CutProof = { members: readonly CommitPin[]; state: unknown };
export interface CutStorage {
  createOrGet(scope: string, name: string, manifest: string): Promise<string>;
  get(scope: string, name: string): Promise<string | null>;
}
type CutLink = {
  module: WebAssembly.Module;
  loadProof(scope: string, digest: string): Promise<CutProof | null>;
};

function memory(): CutStorage {
  const names = new Map<string, string>();
  return {
    async createOrGet(scope, name, manifest) {
      const key = canonical([scope, name]);
      const existing = names.get(key);
      if (existing !== undefined) return existing;
      names.set(key, manifest);
      return manifest;
    },
    async get(scope, name) {
      return names.get(canonical([scope, name])) ?? null;
    },
  };
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.isWellFormed();
}

const nonAscii = /[^\x00-\x7f]/;

function encodeCut(cut: Cut) {
  const slot = cut && Object.getOwnPropertyDescriptor(cut, "sourceIdentities");
  const identities: unknown = slot?.value;
  if (Array.isArray(identities)) throw new HostError("InvalidRequest");
  if (!identities || typeof identities !== "object") return canonical(cut);
  const docs = Object.getOwnPropertyNames(identities);
  if (!docs.some(doc => nonAscii.test(doc))) return canonical(cut);
  const prototype = Object.getPrototypeOf(identities);
  if ((prototype !== null && prototype !== Object.prototype) || Object.getOwnPropertySymbols(identities).length) {
    throw new TypeError("Expected canonical JSON");
  }
  const pairs = docs.sort(compareText).map(doc => {
    const property = Object.getOwnPropertyDescriptor(identities, doc)!;
    if (!property.enumerable || !Object.hasOwn(property, "value")) throw new TypeError("Expected canonical JSON");
    return [doc, property.value];
  });
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(cut);
  descriptors["sourceIdentities"] = { ...slot, value: pairs };
  return canonical(Object.create(Object.getPrototypeOf(cut), descriptors));
}

function decodeCut(value: unknown): Cut {
  const cut = value as Cut;
  const pairs: unknown = cut?.sourceIdentities;
  if (!Array.isArray(pairs)) return cut;
  const entries: [string, string][] = [];
  for (const pair of pairs) {
    const previous = entries.at(-1);
    if (!Array.isArray(pair) || pair.length !== 2 || !text(pair[0]) || !text(pair[1]) ||
        (previous && compareText(previous[0], pair[0]) >= 0)) throw new HostError("InvalidRequest");
    entries.push([pair[0], pair[1]]);
  }
  if (!entries.some(([doc]) => nonAscii.test(doc))) throw new HostError("InvalidRequest");
  return { ...cut, sourceIdentities: Object.fromEntries(entries) };
}

export function isCommitPin(pin: unknown): pin is CommitPin {
  return fields(pin, "doc", "tx", "engine", "stateDigest", "commitDigest", "buildDigest") &&
    text(pin.doc) && isTx(pin.tx) && text(pin.engine) &&
    isDigest(pin.stateDigest) && isDigest(pin.commitDigest) && isDigest(pin.buildDigest);
}

function members(value: unknown): CommitPin[] {
  if (!Array.isArray(value) || !value.length) throw new HostError("InvalidRequest");
  const docs = new Set<string>();
  for (const pin of value) {
    if (!isCommitPin(pin) || docs.has(pin.doc)) {
      throw new HostError("InvalidRequest");
    }
    docs.add(pin.doc);
  }
  return value.toSorted((a, b) => compareText(a.doc, b.doc));
}

export function cutProofDigest(proof: CutProof): Promise<string> {
  return sha256(canonical(proof));
}

export type LinkRecord<L, C> = { kind: "link"; index: number; link: L } |
  { kind: "cursor"; index: number; cursor: C };

export function linkRecords<L extends { id: string }, C extends { linkId: string }>(
  { links, cursors }: { links: readonly L[]; cursors: readonly C[] },
) {
  const records = new Map<string, LinkRecord<L, C>>();
  links.forEach((link, index) => records.set("link/" + link.id, { kind: "link", link, index }));
  cursors.forEach((cursor, index) => records.set("cursor/" + cursor.linkId, { kind: "cursor", cursor, index }));
  return records;
}

export class CutCatalog {
  readonly #storage: CutStorage;
  readonly #link: CutLink | undefined;

  constructor({ storage = memory(), link }: { storage?: CutStorage; link?: CutLink } = {}) {
    this.#storage = storage;
    this.#link = link;
  }

  async #verify(scope: string, cut: Cut): Promise<Cut> {
    if (!cut || typeof cut !== "object" || Array.isArray(cut)) throw new HostError("InvalidRequest");
    const { sourceIdentities, ...claim } = cut;
    if ((!fields(claim, "members", "assurance") && !fields(claim, "members", "assurance", "proofDigest")) ||
        (claim.assurance !== "captured" && claim.assurance !== "settled")) throw new HostError("InvalidRequest");
    const pins = members(claim.members);
    if (sourceIdentities !== undefined && (!sourceIdentities || typeof sourceIdentities !== "object" ||
        Array.isArray(sourceIdentities) || Object.keys(sourceIdentities).length !== pins.length ||
        pins.some(({ doc }) => !Object.hasOwn(sourceIdentities, doc) || !text(sourceIdentities[doc])))) {
      throw new HostError("InvalidRequest");
    }
    const { assurance, proofDigest } = claim;
    const checked = { assurance, members: pins, ...(sourceIdentities && { sourceIdentities }) };
    if (proofDigest === undefined && assurance === "captured") return { ...checked, assurance };
    if (!isDigest(proofDigest) || !this.#link) throw new HostError("MissingCutProof");
    const proof = await this.#link.loadProof(scope, proofDigest);
    if (!proof) throw new HostError("MissingCutProof");
    const encoded = canonical(proof);
    if (await sha256(encoded) !== proofDigest) throw new HostError("CutProofMismatch");
    const snapshot = JSON.parse(encoded) as CutProof;
    if (!fields(snapshot, "state", "members") ||
        canonical(members(snapshot.members)) !== canonical(pins)) throw new HostError("CutProofMismatch");
    const engine = loadEngine(this.#link.module);
    if (!("engine" in engine.info) || engine.info.engine !== "mayotray.link/1") throw new HostError("EngineMismatch");
    const result = engine.run({
      v: 1, op: "link.checkCut", state: snapshot.state,
      members: pins.map(({ doc, tx, stateDigest }) => ({ doc, tx, digest: stateDigest })),
    });
    if (!result.ok) throw new HostError(result.code, result.details);
    for (const { engine, tx, stateDigest } of pins) {
      if (engine !== "mayotray.link/1") continue;
      const state = snapshot.state;
      if (!fields(state, "schema", "links", "cursors") || state.schema !== 1 ||
          !Array.isArray(state.links) || !Array.isArray(state.cursors)) throw new HostError("CutProofMismatch");
      const records = Object.fromEntries(linkRecords({ links: state.links, cursors: state.cursors }));
      if (await sha256(canonical({ engine, tx, records })) !== stateDigest) throw new HostError("CutProofMismatch");
    }
    const check = result.value;
    if (!fields(check, "consistent", "settled", "blockers") || typeof check.consistent !== "boolean" ||
        !Array.isArray(check.blockers) || check.settled !== (check.blockers.length === 0)) {
      throw new EngineError("EngineProtocol");
    }
    if (!check.consistent) throw new HostError("InconsistentCut", { blockers: check.blockers });
    if (assurance === "settled" && !check.settled) throw new HostError("CutNotSettled", { blockers: check.blockers });
    return { ...checked, proofDigest };
  }

  async bind(scope: string, name: string, cut: Cut, beforePublish?: () => Promise<void>): Promise<string> {
    if (!text(scope) || !text(name)) throw new HostError("InvalidRequest");
    const manifest = encodeCut(await this.#verify(scope, decodeCut(JSON.parse(encodeCut(cut)))));
    const digest = await sha256(manifest);
    if (beforePublish) await beforePublish();
    const stored = await this.#storage.createOrGet(scope, name, manifest);
    if (stored !== manifest) throw new HostError("NameConflict");
    return digest;
  }

  async resolve(scope: string, name: string): Promise<Cut> {
    if (!text(scope) || !text(name)) throw new HostError("InvalidRequest");
    const manifest = await this.#storage.get(scope, name);
    if (manifest === null) throw new HostError("UnknownTag");
    return this.#verify(scope, decodeCut(parseCanonical(manifest)));
  }
}
