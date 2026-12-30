import { expect, it, vi } from "vitest";
import { canonical } from "../src/canonical.js";
import { createSharedHostClient, type SharedHost } from "../src/client.js";
import type { RevisionEvent } from "../src/revisions.js";

const docId = "orders";
const revision = (tx: string) => ({ tx, engine: "test/1", digest: "a".repeat(64) });
const readAt = (tx: string) => ({ revision: revision(tx), state: [tx] });
const change = (tx: string): RevisionEvent<unknown> => ({
  type: "revision", docId, tx, baseRevision: revision(String(BigInt(tx) - 1n)), revision: revision(tx), diff: {},
});

function setup() {
  let emit: (event: RevisionEvent<unknown>) => void;
  const read = vi.fn(async () => readAt("0"));
  const apply = vi.fn<SharedHost<string[], string, unknown>["apply"]>();
  const unsubscribe = vi.fn();
  const subscribe = vi.fn<SharedHost<string[], string, unknown>["subscribe"]>((_, __, receive) => {
    emit = receive;
    return { ready: Promise.resolve(), poll: async () => {}, unsubscribe };
  });
  const client = createSharedHostClient({ docId, host: { read, apply, subscribe } });
  return { client, read, subscribe, apply, unsubscribe, send: (event: RevisionEvent<unknown>) => emit(event) };
}

it("rejects late response sequences and stale snapshots even before the notified revision arrives", async () => {
  const { client, read, send } = setup();
  const events = vi.fn();
  const leave = client.subscribeView(events);
  await client.poll();
  const slow = Promise.withResolvers<ReturnType<typeof readAt>>();
  read.mockReturnValueOnce(slow.promise);
  const pending = client.refresh();
  read.mockResolvedValueOnce({ ...readAt("0"), state: ["new"] });
  await client.refresh();
  slow.resolve(readAt("0"));
  await pending;
  expect(client.getSnapshot()?.latestState).toEqual(["new"]);
  const newer = Promise.withResolvers<ReturnType<typeof readAt>>();
  read.mockReturnValueOnce(newer.promise);
  send(change("9007199254740993"));
  read.mockResolvedValueOnce(readAt("9007199254740992"));
  await client.refresh();
  expect(client.getSnapshot()?.latestState).toEqual(["new"]);
  newer.resolve(readAt("9007199254740993"));
  await client.poll();
  expect(client.getSnapshot()?.latestState).toEqual(["9007199254740993"]);
  leave();
});

it("deduplicates full resyncs and retains newer edits made while a save was pending", async () => {
  const { client, apply, read, send } = setup();
  const leave = client.subscribeView(vi.fn());
  await client.poll();
  client.setDraft(["first"]);
  const saving = Promise.withResolvers<string>();
  apply.mockReturnValueOnce(saving.promise);
  const commit = client.commitDraft({ requestId: "first" });
  client.setDraft(["second"]);
  const resync = { type: "resync_required", docId, reason: "compacted", floor: "1",
    head: revision("2"), sinceRevision: revision("0") } as const;
  read.mockResolvedValueOnce(readAt("2"));
  send(resync);
  send(resync);
  await client.poll();
  saving.resolve(canonical({ ok: true, value: revision("1") }));
  await commit;
  expect(read).toHaveBeenCalledTimes(2);
  expect(client.getSnapshot()).toEqual({
    latestState: ["2"], latestRevision: revision("2"), baseRevision: revision("0"), draft: ["second"],
  });
  expect(apply).toHaveBeenCalledExactlyOnceWith({ requestId: "first", baseTx: "0", edits: ["first"] });
  leave();
});

it("does not leak a subscription on early unmount and detaches snapshots between views", async () => {
  const { client, read, subscribe, unsubscribe } = setup();
  const slow = Promise.withResolvers<ReturnType<typeof readAt>>();
  read.mockReturnValueOnce(slow.promise);
  const leave = client.subscribeView(vi.fn());
  leave();
  const a = client.subscribeView(event => {
    if (event.type !== "error") event.latestState[0] = "changed";
  });
  const observer = vi.fn();
  const b = client.subscribeView(observer);
  await client.poll();
  slow.resolve(readAt("0"));
  await slow.promise;
  expect(observer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ latestState: ["0"] }));
  expect(subscribe).toHaveBeenCalledOnce();
  a();
  b();
  leave();
  expect(unsubscribe).toHaveBeenCalledOnce();
});
