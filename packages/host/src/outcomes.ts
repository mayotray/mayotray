import { fields, HostError, isDigest } from "./brain.js";
import { canonical, parseCanonical } from "./canonical.js";
import { byteLength, sha256 } from "./history.js";

type Summary = { name: string; inputCut: string; outputCut: string; score: number; promoted: string };
export type OutcomeNode = Readonly<Summary & {
  schema: "mayotray.outcome/1";
  children: readonly string[];
  chosen: string | null;
  deltaSliceDigest: string;
}>;

export interface OutcomeStore {
  put(kind: "node" | "delta", id: string, text: string): Promise<void>;
  get(kind: "node" | "delta", id: string): Promise<string | null>;
  deleteDelta(id: string): Promise<boolean>;
}

function memory(): OutcomeStore {
  const records = { node: new Map<string, string>(), delta: new Map<string, string>() };
  return {
    async put(kind, id, text) { records[kind].set(id, text); },
    async get(kind, id) { return records[kind].get(id) ?? null; },
    async deleteDelta(id) { return records.delta.delete(id); },
  };
}

function check(node: OutcomeNode, text: string) {
  if (byteLength(text) > 2048) throw new HostError("LimitExceeded");
  if (!fields(node, "schema", "name", "inputCut", "outputCut", "score", "promoted", "children", "chosen", "deltaSliceDigest") ||
      node.schema !== "mayotray.outcome/1" || typeof node.name !== "string" || node.name.length === 0 ||
      !isDigest(node.inputCut) || !isDigest(node.outputCut) || !isDigest(node.promoted) ||
      !Number.isSafeInteger(node.score) || !isDigest(node.deltaSliceDigest) ||
      !Array.isArray(node.children) || !node.children.every(isDigest) || new Set(node.children).size !== node.children.length ||
      (node.chosen === null ? node.children.length !== 0 : !node.children.includes(node.chosen))) {
    throw new HostError("InvalidOutcome");
  }
}

export class OutcomeDag {
  constructor(private readonly store: OutcomeStore = memory()) {}

  async #put(node: OutcomeNode, delta?: string) {
    const text = canonical(node);
    check(node, text);
    const id = await sha256(text);
    if (delta !== undefined) await this.store.put("delta", node.deltaSliceDigest, delta);
    await this.store.put("node", id, text);
    return id;
  }

  async get(id: string): Promise<OutcomeNode> {
    if (!isDigest(id)) throw new HostError("MissingOutcome");
    const text = await this.store.get("node", id);
    if (text === null) throw new HostError("MissingOutcome");
    if (await sha256(text) !== id) throw new HostError("CorruptOutcome");
    const node = parseCanonical(text) as OutcomeNode;
    check(node, text);
    return node;
  }

  async record(summary: Summary, delta: unknown) {
    const text = canonical(delta);
    return this.#put({ ...summary, schema: "mayotray.outcome/1", children: [], chosen: null,
      deltaSliceDigest: await sha256(text) }, text);
  }

  async promote(name: string, children: readonly string[], chosen: string) {
    const ids = [...children];
    if (!ids.includes(chosen)) throw new HostError("InvalidPromotion");
    const { node: winner } = await this.lineage(chosen);
    for (const id of ids) {
      if (id !== chosen && (await this.get(id)).inputCut !== winner.inputCut) throw new HostError("InvalidPromotion");
    }
    return this.#put({ ...winner, name, children: ids, chosen });
  }

  async lineage(root: string) {
    const path = [root];
    let node = await this.get(root);
    while (node.chosen !== null) {
      const child = await this.get(node.chosen);
      if (node.inputCut !== child.inputCut || node.outputCut !== child.outputCut || node.score !== child.score ||
          node.promoted !== child.promoted || node.deltaSliceDigest !== child.deltaSliceDigest) {
        throw new HostError("InvalidPromotion");
      }
      path.push(node.chosen);
      node = child;
    }
    const text = await this.store.get("delta", node.deltaSliceDigest);
    if (text === null) throw new HostError("DeltaUnavailable");
    if (await sha256(text) !== node.deltaSliceDigest) throw new HostError("CorruptDelta");
    return { path, node, delta: parseCanonical(text) };
  }

  async pruneRejected(roots: readonly string[]) {
    const pending = [...roots];
    const retained = new Set<string>();
    for (const root of pending) retained.add((await this.lineage(root)).node.deltaSliceDigest);
    const seen = new Set<string>(), rejected = new Set<string>();
    while (pending.length) {
      const id = pending.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const node = await this.get(id);
      pending.push(...node.children);
      if (!retained.has(node.deltaSliceDigest)) rejected.add(node.deltaSliceDigest);
    }
    let count = 0;
    for (const id of rejected) if (await this.store.deleteDelta(id)) count++;
    return count;
  }
}
