import { registryAt, type createDurableLink, type LinkEdit, type LinkState } from "@mayotray/link";
import { context, digest, json, preview, requireDomain, requireInput, type Options, type Report } from "./contract.js";

type Kit = ReturnType<typeof createDurableLink>["kit"];

export function link(state: LinkState, args: Options, kit: Kit): Report {
  function open(current: LinkState) {
    kit.validate({ state: current });
    const { links, cursors } = registryAt(current);
    const enabled = new Set(links.filter(link => link.enabled).map(link => link.id));
    const retries = cursors.filter(cursor => cursor.retry && enabled.has(cursor.linkId));
    const deadLetters = retries.filter(cursor => cursor.retry!.deadLetter).length;
    const base = { summary: `link · tx ${current.tx}`, digest: digest(current),
      counts: { links: links.length, enabled: enabled.size, retries: retries.length - deadLetters, deadLetters } };
    return { links, cursors, retries, base };
  }
  function audit(current: LinkState): Report {
    const { base, retries } = open(current);
    return { ...base, items: retries,
      ...(retries.length && { severity: base.counts.deadLetters ? "error" : "warning" }) };
  }
  if (args.verb === "audit") return audit(state);
  if (args.verb === "preview") {
    const { state: next, diff } = kit.apply({ state: structuredClone(state), baseTx: state.tx, ctx: context,
      edits: [json(args.set!) as LinkEdit] });
    return preview(state, diff, () => audit(next));
  }
  const { links, cursors, base } = open(state);
  const saved = new Map(cursors.map(cursor => [cursor.linkId, cursor]));
  const rows = links.map(link => ({ ...link, cursor: saved.get(link.id) ?? null }));
  if (args.verb === "inspect") return { ...base, items: rows };

  const [, kind, id] = /^(link|doc)\/(.+)$/s.exec(args.target!) ?? [];
  requireInput(kind && id, "Expected --target link/ID or doc/ID");
  const [near, far] = args.verb === "trace" ? ["target", "source"] as const : ["source", "target"] as const;
  const selected = kind === "link" ? rows.find(row => row.id === id) : undefined;
  requireDomain(selected || kind === "doc" && rows.some(row => row.source.doc === id || row.target.doc === id),
    "Unknown link or document");
  const items = selected && args.verb === "trace" ? [selected] : [];
  const docs = new Set([selected ? selected[far].doc : id]);
  for (const doc of docs) {
    for (const row of rows) {
      if (row === selected || !row.enabled || row[near].doc !== doc) continue;
      items.push(row);
      docs.add(row[far].doc);
    }
  }
  return { ...base, items };
}
