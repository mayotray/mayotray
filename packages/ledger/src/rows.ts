import { canonical, compareRows, encodeSortableKey, HostError, parseCanonical } from "@mayotray/host";
import type { Patch, Row } from "@mayotray/host";
import { account, close, entry, metadata } from "./protocol.js";
import type { Account, Mutation, Snapshot } from "./types.js";

const positionKey = (position: number) => encodeSortableKey([{ kind: "int", value: String(position) }]);
const record = (relation: string, key: string, body: unknown): Row => ({ relation, key, body: canonical(body) });

function stored(condition: unknown): asserts condition {
  if (!condition) throw new HostError("CorruptHistory");
}

function header({ engine, schema, tx }: Snapshot) {
  return canonical({ engine, schema, tx });
}

export function toRows({ accounts, closes, entries, ...meta }: Snapshot): Row[] {
  return [
    record("meta", "[]", meta),
    ...accounts.map(account => record("account", canonical(account.id), account)),
    ...closes.map(close => record("close", canonical(close.through), close)),
    ...entries.map((entry, position) => record("entry", positionKey(position), entry)),
  ];
}

function findAccount(accounts: readonly Account[], id: string): Account | undefined {
  let lo = 0, hi = accounts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const account = accounts[mid]!;
    if (account.id === id) return account;
    if (account.id < id) lo = mid + 1;
    else hi = mid;
  }
}

export function projectPatch({ before, state, diff }: Mutation & { before: Snapshot }): Patch[] | undefined {
  if (diff.baseTx !== before.tx || diff.tx !== state.tx || before.tx === state.tx ||
      state.entries.length < before.entries.length || state.closes.length < before.closes.length) return undefined;

  const patch: Patch[] = [{ relation: "meta", key: "[]", before: header(before), after: header(state) }];
  const entryIds = new Set<string>();
  let closedThrough = false;
  let accountsAdded = 0;
  for (const { element: { named: { key } } } of diff.changedInputs) {
    if (key === "closedThrough") {
      closedThrough = true;
    } else if (key.startsWith("account/")) {
      const id = key.slice("account/".length);
      const next = findAccount(state.accounts, id);
      if (!next) return undefined;
      const previous = findAccount(before.accounts, id);
      if (!previous) accountsAdded++;
      const oldBody = previous ? canonical(previous) : null;
      const newBody = canonical(next);
      if (oldBody !== newBody) patch.push({ relation: "account", key: canonical(id), before: oldBody, after: newBody });
    } else if (key.startsWith("entry/")) {
      entryIds.add(key.slice("entry/".length));
    } else {
      return undefined;
    }
  }
  if (state.accounts.length - before.accounts.length !== accountsAdded ||
      state.entries.length - before.entries.length !== entryIds.size ||
      (state.closes.length > before.closes.length) !== closedThrough) return undefined;

  for (let i = before.entries.length; i < state.entries.length; i++) {
    const posting = state.entries[i]!;
    if (!entryIds.delete(posting.id)) return undefined;
    patch.push({ relation: "entry", key: positionKey(i), before: null, after: canonical(posting) });
  }
  for (let i = before.closes.length; i < state.closes.length; i++) {
    const period = state.closes[i]!;
    patch.push({ relation: "close", key: canonical(period.through), before: null, after: canonical(period) });
  }
  return patch.sort(compareRows);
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
