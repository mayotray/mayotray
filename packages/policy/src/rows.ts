import { canonical, encodeSortableKey, HostError, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { metadata, rule, vocabulary } from "./protocol.js";
import type { Rule, Snapshot } from "./types.js";

const keyFor = (value: string) => encodeSortableKey([{ kind: "str", value }]);
const row = (relation: string, key: string, body: unknown): Row => ({ relation, key, body: canonical(body) });

export function toRows({ vocabulary, rules, ...meta }: Snapshot): Row[] {
  return [
    row("meta", "[]", meta),
    row("vocabulary", "[]", vocabulary),
    ...rules.map(rule => row("rule", keyFor(rule.id), rule)),
  ];
}

function stored(condition: unknown): asserts condition {
  if (!condition) throw new HostError("CorruptHistory");
}

export function fromRows(rows: readonly Row[]): Snapshot {
  let meta: Pick<Snapshot, "engine" | "schema" | "tx"> | undefined;
  let schema: Snapshot["vocabulary"] | undefined;
  const rules = new Map<string, Required<Rule>>();
  for (const { relation, key, body } of rows) {
    let value: unknown;
    try {
      value = parseCanonical(body);
    } catch {
      throw new HostError("CorruptHistory");
    }
    switch (relation) {
      case "meta":
        stored(key === "[]" && !meta && metadata(value));
        meta = value;
        break;
      case "vocabulary":
        stored(key === "[]" && !schema && vocabulary(value));
        schema = value;
        break;
      case "rule":
        stored(rule(value) && key === keyFor(value.id) && !rules.has(value.id));
        rules.set(value.id, value);
        break;
      default:
        throw new HostError("CorruptHistory");
    }
  }
  stored(meta && schema);
  return { ...meta, vocabulary: schema, rules: [...rules.values()].sort((a, b) => a.id < b.id ? -1 : 1) };
}
