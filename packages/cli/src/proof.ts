import { canonical, type Commit, type CommitPin, type SliceBounds } from "@mayotray/host";
import { createLink, linkWasmUrl, type CutMember } from "@mayotray/link";
import { digest, json, read, requireDomain, requireInput, text, wasm, type Options, type Report, type Row } from "./contract.js";
import { catalog, diff, history, settled, snapshot, type Catalog, type Proof, type Slice, type Source } from "./history.js";
import { impact, lineage, verifyUses, type Evidence } from "./lineage.js";
import { replay, restore } from "./registry.js";

type Bundle = Evidence & { slice?: Slice; slices?: Slice[]; commits?: Commit[]; catalog?: Catalog };
type Pins = Partial<SliceBounds> & {
  bounds?: SliceBounds[]; cutDigest?: string; catalogDigest?: string; useIds?: string[]; inputPins?: CommitPin[];
};

function parse(input: Row) {
  const bundle: Bundle = input.schema === "mayotray.slice/1" ? { slice: input as Slice } : input;
  const { slice, slices = slice ? [slice] : [], commits, cut, uses, outcomes } = bundle;
  requireInput(Object.keys(bundle).every(k => ["slice", "slices", "commits", "cut", "catalog", "uses", "outcomes"].includes(k)) &&
    [slice, bundle.slices, commits].filter(x => x !== undefined).length <= 1 &&
    Array.isArray(slices) && ((slice === undefined && bundle.slices === undefined) || slices.length > 0) &&
    slices.every(s => s?.schema === "mayotray.slice/1" && Object.keys(s).length === 4 &&
      Array.isArray(s.tail) && s.anchor?.commit?.header && s.anchor.state && s.end) &&
    (commits === undefined || (Array.isArray(commits) && commits.length > 0)) &&
    (bundle.catalog === undefined || (bundle.catalog && typeof bundle.catalog === "object" && !Array.isArray(bundle.catalog))) &&
    (cut === undefined || (cut && Array.isArray(cut.members) && cut.members.length > 0 && cut.state)) &&
    (uses === undefined || Array.isArray(uses)) && (outcomes === undefined || Array.isArray(outcomes)), "Invalid proof bundle");
  requireDomain(slices.length <= 32 && slices.every(s => s.tail.length <= 1000) &&
    slices.reduce((n, s) => n + s.tail.length + 1, commits?.length ?? 0) <= 1024 && (commits?.length ?? 0) <= 1001 &&
    (cut?.members.length ?? 0) <= 256 && (cut?.state.links?.length ?? 0) <= 1024 &&
    (uses?.length ?? 0) <= 256 && (outcomes?.length ?? 0) <= 256, "Proof limit exceeded");
  if (cut && "digest" in cut.members[0]!) {
    requireDomain(Object.keys(cut).every(key => ["schema", "state", "members"].includes(key)) &&
      (!("schema" in cut) || cut.schema === "mayotray.cli.cut/1") &&
      cut.members.every(m => "digest" in m && Object.keys(m).length === 3 && typeof m.digest === "string" &&
        typeof m.tx === "string" && typeof m.doc === "string"), "Invalid legacy Cut");
  }
  const sources: Source[] = commits ? [{ commits }] : slices.map(slice => ({
    slice, commits: [slice.anchor.commit, ...slice.tail.map(entry => entry.commit)],
  }));
  return { bundle, sources };
}

async function open(bundle: Bundle, sources: Source[], args: Options) {
  const pins: Pins = args.pins ? json(text(read(args.pins))) : {};
  const { start, end, cutDigest, catalogDigest } = pins;
  requireInput(Object.keys(pins).every(k => ["start", "end", "bounds", "cutDigest", "catalogDigest",
    "useIds", "inputPins"].includes(k)) && (start === undefined) === (end === undefined) &&
    (start === undefined || (start && end && pins.bounds === undefined)) &&
    (pins.bounds === undefined || (Array.isArray(pins.bounds) && pins.bounds.length > 0)) &&
    (pins.inputPins === undefined || (Array.isArray(pins.inputPins) && pins.inputPins.length <= 1024)),
    "Invalid pins file");
  const bounds = pins.bounds ?? (start && end ? [{ start, end }] : []);
  requireInput(Array.isArray(bounds) && (!sources.length || bounds.length), "Supply trusted start and end pins with --pins FILE");
  requireInput(!bundle.catalog || catalogDigest, "Supply catalogDigest with --pins FILE");
  requireDomain(catalogDigest === undefined || bundle.catalog, "Missing catalog");
  const index = history(sources, bounds);
  if (bundle.catalog) await catalog(index, bundle.catalog, catalogDigest!);
  const cut = bundle.cut;
  const trusted = [...index.commits.values()].map(({ pin }) => pin);
  if (cutDigest !== undefined) requireDomain(cut && digest(cut) === cutDigest, "Cut digest mismatch");
  const checks: Row[] = [];
  let unsettled = false;
  if (cut) {
    if ("digest" in cut.members[0]!) {
      requireInput(args.verb === "verify" && !args.at, "Legacy Cut members support verification only");
      requireInput(!args.pins || bounds.length || pins.useIds || cutDigest, "Expected cutDigest");
      const members = cut.members as CutMember[];
      for (const { end } of bounds) {
        requireDomain(members.some(m => m.doc === end.doc && m.tx === end.tx && m.digest === end.stateDigest),
          "Closing revision absent from cut");
      }
      const check = createLink(wasm(linkWasmUrl)).checkCut({ state: cut.state, members });
      checks.push({ consistent: check.consistent, settled: check.settled }, ...check.blockers);
      unsettled = !check.consistent || !check.settled;
    } else {
      requireInput(cutDigest, "Supply cutDigest with --pins FILE");
      const proof = cut as Proof;
      await settled(proof);
      const members = new Set(proof.members.map(pin => canonical(pin)));
      for (const { end } of bounds) requireDomain(members.has(canonical(end)), "Closing pin absent from Cut");
      requireDomain(!index.cuts.has(cutDigest), "Duplicate Cut name");
      index.cuts.set(cutDigest, proof.members);
      trusted.push(...proof.members);
      index.items.push({ kind: "cut", cutDigest, members: proof.members });
      checks.push({ grade: "cut", consistent: true, settled: true, cutDigest });
    }
  }
  return { index, pins, bounds, trusted, checks, unsettled };
}

export async function select(input: Row, args: Options): Promise<Row> {
  const { bundle, sources } = parse(input);
  requireDomain(sources.length, "Snapshot history unavailable");
  const { index } = await open(bundle, sources, args);
  return snapshot(index, args.at!, args.doc);
}

export async function proof(input: Row, args: Options): Promise<Report> {
  const { bundle, sources } = parse(input);
  const { cut, uses, outcomes } = bundle;
  if (cut) createLink(wasm(linkWasmUrl)).validate(cut.state);
  if (args.verb === "impact") {
    requireInput(cut || uses, "Expected cut or uses for impact");
    return impact(bundle, args.target!);
  }
  if (args.verb === "lineage") return lineage(bundle, args.target!);
  const counts = { commits: sources.reduce((n, s) => n + s.commits.length, 0),
    links: cut?.state.links.length ?? 0, uses: uses?.length ?? 0 };
  const items: Row[] = sources.map(({ commits }) => {
    const first = commits[0]!.header, last = commits.at(-1)!;
    return { doc: first.doc, engine: first.engine, start: first.tx, end: last.header.tx, commit: last.commitDigest };
  });
  const hash = sources.length === 1 ? sources[0]!.commits.at(-1)!.header.stateDigest : digest(input);
  if (args.verb === "inspect") return { summary: "brain · unverified", digest: hash, counts,
    items: [...items, ...(cut?.state.links ?? [])] };
  requireInput(sources.length || (args.verb === "verify" && (cut || uses?.length)), "Expected pinned history or proof");
  requireInput(args.verb !== "verify" || !outcomes, "Use lineage for Outcomes");
  const { index, bounds, pins, trusted, checks, unsettled } = await open(bundle, sources, args);
  if (args.verb === "log") return { summary: "brain · pinned headers and supplied catalog",
    counts, digest: digest(index.items), items: index.items };
  if (args.verb === "diff") return diff(index, args);
  if (args.verb === "replay") {
    const results = [];
    for (const [i, source] of sources.entries()) {
      requireDomain(source.slice, "Executable slice unavailable");
      const result = await (args.restore ? restore : replay)(source.slice, bounds[i]!);
      results.push({ doc: bounds[i]!.end.doc, grade: result.grade, revision: result.revision,
        assurance: result.grade === "restore" ? "degraded" : "exact" });
    }
    return { summary: args.restore ? "brain · restored (degraded)" : "brain · re-executed (exact)",
      digest: hash, items: results, counts, ...(args.restore && { severity: "warning" as const }) };
  }
  requireInput(args.verb === "verify", "Expected a history verb");
  for (const [i, source] of sources.entries()) {
    const grade = source.slice ? (await replay(source.slice, bounds[i]!)).grade : "headers";
    items.push({ grade, tx: bounds[i]!.end.tx });
  }
  items.push(...checks);
  if (unsettled) return { summary: "link · unsettled cut", severity: "error", digest: digest(cut), items, counts };
  if (uses) {
    requireInput(uses.length && pins.useIds, "Supply trusted useIds with --pins FILE");
    items.push(...await verifyUses(uses, pins.useIds, [...trusted, ...(pins.inputPins ?? [])]));
  } else requireDomain(!pins.useIds && !pins.inputPins, "Missing Use records");
  return { summary: uses ? "brain · Uses verified" : bundle.commits ? "brain · headers verified" :
    sources.length ? "brain · re-executed" : "link · settled cut", digest: hash, items, counts };
}
