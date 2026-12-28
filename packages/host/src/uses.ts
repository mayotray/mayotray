import { fields, HostError, isDigest, isTx } from "./brain.js";
import { canonical, parseCanonical } from "./canonical.js";
import { sha256 } from "./history.js";

import type { CommitPin } from "./types.js";
type Inputs = { report: string; inputPins: readonly Readonly<CommitPin>[] };
type Evidence = { builds: readonly string[]; checks: Readonly<Record<string, unknown>> };
type Rendered<T> = Evidence & { output: T };

export type Use = Readonly<Inputs & Evidence & {
  schema: "mayotray.use/1";
  outputDigest: string;
  supersedes: string | null;
}>;
export type BuildAdvisory = Readonly<{ schema: "mayotray.advisory/1"; buildDigest: string; reason: string }>;

export interface UseStore {
  append(id: string, text: string): Promise<boolean>;
  get(id: string): Promise<string | null>;
  entries(): AsyncIterable<readonly [string, string]>;
}

function memory(): UseStore {
  const log = new Map<string, string>();
  return {
    async append(id, text) {
      if (log.has(id)) return false;
      log.set(id, text);
      return true;
    },
    async get(id) { return log.get(id) ?? null; },
    async *entries() { yield* log; },
  };
}

function validInputs({ report, inputPins }: Inputs) {
  return typeof report === "string" && report.length > 0 && Array.isArray(inputPins) && inputPins.length > 0 &&
    inputPins.every(p => fields(p, "doc", "tx", "engine", "stateDigest", "commitDigest", "buildDigest") &&
      typeof p.doc === "string" && p.doc.length > 0 && typeof p.engine === "string" && p.engine.length > 0 &&
      isTx(p.tx) && isDigest(p.stateDigest) && isDigest(p.commitDigest) && isDigest(p.buildDigest));
}

function check(record: Use | BuildAdvisory) {
  if (record?.schema === "mayotray.advisory/1" && fields(record, "schema", "buildDigest", "reason") &&
      isDigest(record.buildDigest) && typeof record.reason === "string" && record.reason.length > 0) return;
  if (record?.schema === "mayotray.use/1" &&
      fields(record, "schema", "report", "builds", "inputPins", "checks", "outputDigest", "supersedes") &&
      validInputs(record) && Array.isArray(record.builds) && record.builds.length > 0 && record.builds.every(isDigest) &&
      isDigest(record.outputDigest) && (record.supersedes === null || isDigest(record.supersedes)) &&
      record.checks !== null && typeof record.checks === "object" && !Array.isArray(record.checks)) return;
  throw new HostError("InvalidUse");
}

async function decode(id: string, text: string) {
  if (await sha256(text) !== id) throw new HostError("CorruptUse");
  const record = parseCanonical(text) as Use | BuildAdvisory;
  check(record);
  return record;
}

export class UseLog {
  constructor(private readonly store: UseStore = memory()) {}

  async #append(record: Use | BuildAdvisory) {
    check(record);
    const text = canonical(record);
    const id = await sha256(text);
    if (!await this.store.append(id, text)) throw new HostError("AlreadyRecorded");
    return id;
  }

  async get(id: string): Promise<Use> {
    if (!isDigest(id)) throw new HostError("UnknownUse");
    const text = await this.store.get(id);
    if (text === null) throw new HostError("UnknownUse");
    const record = await decode(id, text);
    if (record.schema !== "mayotray.use/1") throw new HostError("UnknownUse");
    return record;
  }

  async publish<T>(request: Inputs | { supersedes: string },
    render: (inputs: Readonly<Inputs>) => Rendered<T> | Promise<Rendered<T>>) {
    const ref = JSON.parse(canonical(request)) as typeof request;
    if (!fields(ref, "report", "inputPins") && !fields(ref, "supersedes")) throw new HostError("InvalidUse");
    const { report, inputPins } = "supersedes" in ref ? await this.get(ref.supersedes) : ref;
    if (!validInputs({ report, inputPins })) throw new HostError("InvalidUse");
    inputPins.forEach(Object.freeze);
    const result = await render(Object.freeze({ report, inputPins: Object.freeze(inputPins) }));
    const { builds, checks } = JSON.parse(canonical({ builds: result.builds, checks: result.checks })) as Evidence;
    const output: T = structuredClone(result.output);
    const outputDigest = await sha256(output instanceof Uint8Array ? new Uint8Array(output) : canonical(output));
    const use: Use = {
      schema: "mayotray.use/1", report, inputPins, builds, checks,
      outputDigest, supersedes: "supersedes" in ref ? ref.supersedes : null,
    };
    const id = await this.#append(use);
    return { id, use, output };
  }

  advise(buildDigest: string, reason: string) {
    return this.#append({ schema: "mayotray.advisory/1", buildDigest, reason });
  }

  async *entries() {
    for await (const [id, text] of this.store.entries()) yield { id, record: await decode(id, text) };
  }

  async affected() {
    const uses: { id: string; use: Use }[] = [];
    const byBuild = new Map<string, BuildAdvisory[]>();
    for await (const { id, record } of this.entries()) {
      if (record.schema === "mayotray.use/1") uses.push({ id, use: record });
      else {
        const list = byBuild.get(record.buildDigest) ?? [];
        list.push(record);
        byBuild.set(record.buildDigest, list);
      }
    }
    return uses.flatMap(({ id, use }) => {
      const advisories = [...new Set(use.builds)].flatMap(build => byBuild.get(build) ?? []);
      return advisories.length ? [{ id, use, advisories }] : [];
    });
  }
}
