import { canonical, compareRows, CutCatalog, type Commit, type CommitPin, type ExecutableSlice, type TxMeta,
  type Patch, type SliceBounds } from "@mayotray/host";
import { linkWasmUrl, type LinkRegistry } from "@mayotray/link";
import { digest, requireDomain, requireInput, wasm, type Options, type Report, type Row } from "./contract.js";
import { historyPort, pinnedKind, replay, replayRows, type Kind } from "./registry.js";

export type Slice = ExecutableSlice<Row>;
export type Source = { commits: Commit[]; slice?: Slice };
export type Proof = { state: LinkRegistry; members: CommitPin[] };
export type Catalog = {
  branches?: { name: string; head: CommitPin; fork?: CommitPin }[];
  cuts?: { name: string; proof: Proof }[];
  tags?: { name: string; cut: string }[];
};
type Location = { source: Source; offset: number; pin: CommitPin };

const sha = (s: unknown) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const unsigned = (s: unknown) => typeof s === "string" && /^(0|[1-9]\d{0,19})$/.test(s) && BigInt(s) <= 0xffffffffffffffffn;
const string = (s: unknown) => typeof s === "string" && s.length > 0;
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const revision = ({ engine, tx, stateDigest: digest }: CommitPin) => ({ engine, tx, digest });

function validMeta(meta: TxMeta) {
  return string(meta?.actor) && ["event", "decision", "derived", "revert"].includes(meta.cause) &&
    (meta.reason === undefined || string(meta.reason)) && (meta.outcomeId === undefined || string(meta.outcomeId)) &&
    (meta.evidenceRefs === undefined || (Array.isArray(meta.evidenceRefs) && meta.evidenceRefs.every(string))) &&
    (meta.inputTags === undefined || (meta.inputTags && typeof meta.inputTags === "object" &&
      !Array.isArray(meta.inputTags) && Object.values(meta.inputTags).every(string))) &&
    Object.keys(meta).every(k => ["actor", "cause", "outcomeId", "inputTags", "reason", "evidenceRefs"].includes(k));
}

function header(commit: Commit, prior: Location | undefined, refusal: string): CommitPin {
  const previous = prior?.pin;
  const previousTime = prior?.source.commits[prior.offset]?.header.recordedAtMs;
  const h = commit.header;
  const { doc, engine, tx, buildDigest, stateDigest, recordedAtMs, observedAtMs } = h;
  requireDomain(h.schema === "mayotray.commit/1" &&
    Object.keys(h).length === 14 + Number(recordedAtMs !== undefined) + Number(observedAtMs !== undefined) &&
    (recordedAtMs === undefined || unsigned(recordedAtMs)) &&
    (observedAtMs === undefined || (tx !== "0" && unsigned(observedAtMs) && recordedAtMs !== undefined &&
      BigInt(observedAtMs) < BigInt(recordedAtMs) && (!prior || previousTime === recordedAtMs))) &&
    Object.keys(commit).length === 2 && string(doc) && string(engine) && string(h.build) && string(h.tier) &&
    unsigned(tx) &&
    (tx === "0" ? h.parentCommitDigest === null : sha(h.parentCommitDigest)) &&
    (!previous || (previous.doc === doc && previous.engine === engine && previous.commitDigest === h.parentCommitDigest)) &&
    buildDigest && [buildDigest, stateDigest, h.opDigest, h.ctxDigest, h.diffDigest, h.patchDigest].every(sha) &&
    validMeta(h.txMeta) && digest(h) === commit.commitDigest, refusal);
  return { doc, engine, tx, stateDigest, buildDigest, commitDigest: commit.commitDigest };
}

export function history(sources: Source[], bounds: SliceBounds[]) {
  const docs = new Map<string, Location[]>();
  const commits = new Map<string, Location>();
  const branches = new Map<string, CommitPin>();
  const cuts = new Map<string, CommitPin[]>();
  const tags = new Map<string, string>();
  const items: Row[] = [];
  requireDomain(sources.length === bounds.length, "History bounds mismatch");
  const brain = sources.length ? historyPort() : undefined;
  for (const [i, source] of sources.entries()) {
    const { start, end } = bounds[i]!;
    const chain: Location[] = [];
    for (const [offset, commit] of source.commits.entries()) {
      const pin = header(commit, chain.at(-1), source.slice ? "CorruptHistory" : "Broken Commit Header chain");
      const location = { pin, source, offset };
      chain.push(location);
      commits.set(pin.commitDigest, location);
      items.push({ kind: "commit", ...commit });
    }
    requireDomain(start && end && same(chain[0]!.pin, start) && same(chain.at(-1)!.pin, end) &&
      (!source.slice || same(source.slice.end, end)), "CorruptHistory");
    requireDomain(!docs.has(start.doc), "Duplicate document history");
    docs.set(start.doc, chain);
    const revisions = chain.map(({ pin, offset }) => {
      const { recordedAtMs } = source.commits[offset]!.header;
      return { ...revision(pin), ...(recordedAtMs !== undefined && { recordedAtMs }) };
    });
    for (let j = 0; j < revisions.length; j += 128) {
      const links = revisions.slice(j + 1, j + 129).map((revision, k) => ({ base: revisions[j + k]!, revision }));
      brain!.verify({ start: revisions[j]!, links, end: revisions[j + links.length]! });
    }
  }
  return { docs, commits, branches, cuts, tags, items };
}
type History = ReturnType<typeof history>;

export async function settled(proof: Proof) {
  requireDomain(Array.isArray(proof?.members) && proof.members.length <= 256 &&
    Array.isArray(proof.state?.links) && proof.state.links.length <= 1024, "Invalid Cut proof");
  const link = { module: wasm(linkWasmUrl), async loadProof() { return proof; } };
  await new CutCatalog({ link }).bind("cli", "cut", {
    assurance: "settled", members: proof.members, proofDigest: digest(proof),
  });
}

function pinned(index: History, pin: CommitPin) {
  const location = index.commits.get(pin?.commitDigest);
  requireDomain(location && same(location.pin, pin), "Commit pin mismatch");
  return location;
}

export async function catalog(index: History, value: Catalog, trusted: string) {
  requireDomain(digest(value) === trusted, "Catalog digest mismatch");
  const { branches = [], cuts = [], tags = [] } = value;
  requireDomain(Object.keys(value).every(k => ["branches", "cuts", "tags"].includes(k)) &&
    [branches, cuts, tags].every(a => Array.isArray(a) && a.length <= 64), "Invalid history catalog");
  function nameAvailable(name: string, map: Map<string, unknown>) {
    requireDomain(string(name) && name.length <= 256 && !name.includes("..") && !/[\r\n]/.test(name) &&
      !map.has(name), "Invalid catalog name");
  }
  for (const { name, head, fork } of branches) {
    nameAvailable(name, index.branches);
    const { source } = pinned(index, head);
    index.branches.set(name, head);
    index.items.push({ kind: "branch", name, head });
    if (fork !== undefined) {
      pinned(index, fork);
      const genesis = source.commits[0]!.header;
      requireDomain(genesis.tx === "0" && fork.doc !== head.doc && fork.engine === head.engine &&
        genesis.opDigest === digest({ op: "fork", source: fork.doc, revision: revision(fork) }), "Fork mismatch");
      index.items.push({ kind: "fork", name, from: fork, doc: head.doc });
    }
  }
  for (const { name, proof } of cuts) {
    nameAvailable(name, index.cuts);
    await settled(proof);
    for (const pin of proof.members) pinned(index, pin);
    index.cuts.set(name, proof.members);
    index.items.push({ kind: "cut", name, cutDigest: digest(proof), members: proof.members });
  }
  for (const { name, cut } of tags) {
    nameAvailable(name, index.tags);
    requireDomain(index.cuts.has(cut), "Unknown cut for tag");
    index.tags.set(name, cut);
    index.items.push({ kind: "tag", name, cut });
  }
}

function resolve(index: History, selector: string, doc?: string) {
  const match = /^(?:(rev|branch|cut|tag):)?(.+)$/.exec(selector);
  requireInput(match, "Expected revision, branch, cut or tag");
  const kind = match[1] ?? "rev", id = match[2]!;
  if (kind === "branch") {
    const pin = index.branches.get(id);
    requireDomain(pin && (doc === undefined || doc === pin.doc), "Branch unavailable");
    return pinned(index, pin);
  }
  if (kind === "cut" || kind === "tag") {
    const name = kind === "cut" ? id : index.tags.get(id);
    const members = name && index.cuts.get(name);
    requireDomain(members, "Cut or tag unavailable");
    requireInput(doc || members.length === 1, "Specify --doc for a multi-document Cut");
    const pin = members.find(pin => doc === undefined || pin.doc === doc);
    requireDomain(pin, "Document absent from Cut");
    return pinned(index, pin);
  }
  if (sha(id)) {
    const location = index.commits.get(id);
    requireDomain(location && (doc === undefined || location.pin.doc === doc), "Revision unavailable");
    return location;
  }
  requireInput(/^(0|[1-9]\d{0,19})$/.test(id), "Expected revision tx or Commit digest");
  requireInput(doc || index.docs.size === 1, "Specify --doc for a multi-document history");
  const chain = index.docs.get(doc ?? index.docs.keys().next().value!);
  requireDomain(chain, "Document unavailable");
  requireDomain(BigInt(id) >= BigInt(chain[0]!.pin.tx), "BelowFloor");
  const location = chain.find(({ pin }) => pin.tx === id);
  requireDomain(location, "Revision unavailable");
  return location;
}

function prefixAt(index: History, selector: string, doc?: string): [Slice, SliceBounds] {
  const { source: { slice }, pin, offset } = resolve(index, selector, doc);
  requireDomain(slice, "Snapshot unavailable from headers");
  const start = index.docs.get(pin.doc)![0]!.pin;
  return [{ ...slice, tail: slice.tail.slice(0, offset), end: pin }, { start, end: pin }];
}

export async function snapshot(index: History, selector: string, doc?: string): Promise<{ state: Row; kind: Kind }> {
  const [slice, pins] = prefixAt(index, selector, doc);
  const { state } = await replay(slice, pins);
  return { state, kind: pinnedKind(state, pins) };
}

async function rowsAt(prefix: [Slice, SliceBounds]) {
  return new Map((await replayRows(...prefix)).map(row => [canonical([row.relation, row.key]), row]));
}

export async function diff(index: History, { range, doc }: Options): Promise<Report> {
  const [a, b, extra] = range!.split("..");
  requireInput(a && b && extra === undefined, "Expected A..B");
  const from = prefixAt(index, a, doc), to = prefixAt(index, b, doc);
  requireDomain(from[1].end.engine === to[1].end.engine, "EngineMismatch");
  const left = await rowsAt(from), right = await rowsAt(to);
  const items: Patch[] = [];
  for (const id of new Set([...left.keys(), ...right.keys()])) {
    const l = left.get(id), r = right.get(id);
    if (l?.body === r?.body) continue;
    const { relation, key } = (l ?? r)!;
    items.push({ relation, key, before: l?.body ?? null, after: r?.body ?? null });
  }
  items.sort(compareRows);
  return { summary: `brain · structural diff ${range}`, digest: digest(items), items, counts: { changes: items.length } };
}
