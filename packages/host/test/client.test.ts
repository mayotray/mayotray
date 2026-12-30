import { expect, it, vi } from "vitest";
import { canonical } from "../src/canonical.js";
import { createSharedHostClient, type SharedHost } from "../src/client.js";
import { HostError } from "../src/integrity.js";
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

it("delivers the latest revision on the first remount poll without waiting for the old read", async () => {
  const { client, read, send } = setup();
  read.mockResolvedValueOnce(readAt("4"));
  const leave = client.subscribeView(vi.fn());
  await client.poll();
  const old = Promise.withResolvers<ReturnType<typeof readAt>>();
  read.mockReturnValueOnce(old.promise).mockResolvedValueOnce(readAt("5"));
  send(change("5"));
  expect(read).toHaveBeenCalledTimes(2);
  leave();

  const seen: string[] = [];
  const unmount = client.subscribeView(event => {
    if (event.type !== "error") seen.push(event.latestRevision.tx);
  });
  send(change("5"));
  const poll = client.poll();
  expect(read).toHaveBeenCalledTimes(3);
  await poll;
  expect(seen).toEqual(["4", "5"]);
  expect(client.getSnapshot()?.latestState).toEqual(["5"]);
  old.resolve(readAt("5"));
  await old.promise;
  expect(seen).toEqual(["4", "5"]);
  unmount();
});

it("keeps a remounted read shared when the obsolete read finishes first", async () => {
  const { client, read, send } = setup();
  const leave = client.subscribeView(vi.fn());
  await client.poll();
  const old = Promise.withResolvers<ReturnType<typeof readAt>>();
  const current = Promise.withResolvers<ReturnType<typeof readAt>>();
  read.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  send(change("1"));
  leave();
  const view = vi.fn();
  const unmount = client.subscribeView(view);
  send(change("1"));
  const poll = client.poll();
  expect(read).toHaveBeenCalledTimes(3);
  old.resolve(readAt("1"));
  await old.promise;
  await Promise.resolve();
  send(change("1"));
  expect(read).toHaveBeenCalledTimes(3);
  current.resolve(readAt("1"));
  await poll;
  expect(view).toHaveBeenLastCalledWith(expect.objectContaining({ latestState: ["1"] }));
  unmount();
});

it("keeps the exact durable receipt when the post-commit read fails", async () => {
  const { client, apply, read } = setup();
  const leave = client.subscribeView(vi.fn());
  await client.poll();
  client.setDraft(["edit"]);
  const receipt = canonical({ ok: true, v: 1, value: { ...revision("1"), counts: { changes: 1 } } });
  const cause = new Error("offline");
  apply.mockResolvedValueOnce(receipt);
  read.mockRejectedValueOnce(cause);
  const save = client.commitDraft({ requestId: "save" });
  await expect(save).rejects.toBeInstanceOf(HostError);
  await expect(save).rejects.toMatchObject({ code: "RefreshFailed", details: { committed: true, receipt, cause } });
  expect(client.getSnapshot()).toMatchObject({ latestState: ["0"], draft: null });
  read.mockResolvedValueOnce(readAt("1"));
  await client.poll();
  expect(client.getSnapshot()?.latestState).toEqual(["1"]);
  expect(apply).toHaveBeenCalledOnce();
  leave();
});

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
