import { canonical, encodeSortableKey, HostError, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { account, close, entry, metadata } from "./protocol.js";
import type { Snapshot } from "./types.js";

const positionKey = (position: number) => encodeSortableKey([{ kind: "int", value: String(position) }]);
const record = (relation: string, key: string, body: unknown): Row => ({ relation, key, body: canonical(body) });

function stored(condition: unknown): asserts condition {
  if (!condition) throw new HostError("CorruptHistory");
}

export function toRows({ accounts, closes, entries, ...meta }: Snapshot): Row[] {
  return [
    record("meta", "[]", meta),
    ...accounts.map(account => record("account", canonical(account.id), account)),
    ...closes.map(close => record("close", canonical(close.through), close)),
    ...entries.map((entry, position) => record("entry", positionKey(position), entry)),
  ];
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Pick<Snapshot, "engine" | "schema" | "tx"> | undefined;
  const accounts: Snapshot["accounts"][number][] = [];
  const closes: Snapshot["closes"][number][] = [];
  const entries: Snapshot["entries"][number][] = [];
  const sorted = [...rows].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  for (const { relation, key, body } of sorted) {
    const value = parseCanonical(body);
    switch (relation) {
      case "meta":
        stored(key === "[]" && !meta && metadata(value));
        meta = value;
        break;
      case "account":
        stored(account(value) && key === canonical(value.id) && accounts.at(-1)?.id !== value.id);
        accounts.push(value);
        break;
      case "close":
        stored(close(value) && key === canonical(value.through) && closes.at(-1)?.through !== value.through);
        closes.push(value);
        break;
      case "entry":
        stored(entry(value) && key === positionKey(entries.length));
        entries.push(value);
        break;
      default:
        throw new HostError("CorruptHistory");
    }
  }
  stored(meta);
  return { ...meta, accounts, closes, entries };
}
