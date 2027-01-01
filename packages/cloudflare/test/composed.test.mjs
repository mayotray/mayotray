import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { canonical } from "@mayotray/host";
import { rolldown } from "rolldown";
import { expect, it } from "vitest";
import { context, key, address, set, source, spec, target } from "./composed/model.mjs";
import { workerd } from "./workerd-executable.ts";

const dirOfFixtures = fileURLToPath(new URL("./composed/", import.meta.url));

async function bundle(input, file) {
  const build = await rolldown({
    input: join(dirOfFixtures, input), platform: "neutral",
    external: ["cloudflare:workers", "./board.txt", "./link.wasm", "./sheet.wasm"],
  });
  try {
    await build.write({ file, format: "esm" });
  } finally {
    await build.close();
  }
}

async function stage(dir) {
  await Promise.all([
    mkdir(join(dir, "disk")),
    cp(join(dirOfFixtures, "workerd.capnp"), join(dir, "workerd.capnp")),
    cp(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier1_table.wasm")), join(dir, "sheet.wasm")),
    cp(new URL(import.meta.resolve("@mayotray/link/wasm/link.wasm")), join(dir, "link.wasm")),
    bundle("worker.mjs", join(dir, "worker.mjs")),
    bundle("board.mjs", join(dir, "board.txt")),
  ]);
  for (const name of ["sheet.wasm", "link.wasm"]) {
    expect(WebAssembly.Module.imports(new WebAssembly.Module(await readFile(join(dir, name))))).toEqual([]);
  }
}

async function start(dir) {
  const child = spawn(workerd, ["serve", "--experimental", "--control-fd", "3", "-d", `disk=${join(dir, "disk")}`, "workerd.capnp"], {
    cwd: dir, env: { ...process.env, PWD: dir }, stdio: ["ignore", "ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  const control = createInterface({ input: child.stdio[3] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", text => { stderr = (stderr + text).slice(-8192); });
  async function stop() {
    child.kill("SIGTERM");
    const deadline = setTimeout(() => child.kill("SIGKILL"), 3000);
    try { await closed; } finally { clearTimeout(deadline); control.close(); }
  }
  try {
    const { port } = JSON.parse(await Promise.race([
      once(control, "line", { signal: AbortSignal.timeout(10_000) }).then(([line]) => line),
      closed.then(([code]) => { throw Error(`workerd exited ${code}: ${stderr}`); }),
    ]));
    const origin = `127.0.0.1:${port}`;
    return {
      stop,
      socket: after => openSocket(`ws://${origin}/ws?after=${encodeURIComponent(JSON.stringify(after))}`),
      async call(op, body = {}) {
        const res = await fetch(`http://${origin}/${op}`, {
          method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
        });
        const text = await res.text();
        if (!res.ok) throw Error(`${op} returned HTTP ${res.status}: ${text}\n${stderr}`);
        return JSON.parse(text);
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

function openSocket(url) {
  const socket = new WebSocket(url);
  const queue = [];
  const events = new EventTarget();
  socket.addEventListener("message", ({ data }) => { queue.push(JSON.parse(data)); events.dispatchEvent(new Event("change")); });
  for (const name of ["close", "error"]) socket.addEventListener(name, () => events.dispatchEvent(new Event("change")));
  return {
    send: command => socket.send(JSON.stringify(command)),
    close: () => socket.close(),
    async next() {
      if (!queue.length && socket.readyState < WebSocket.CLOSING) {
        await once(events, "change", { signal: AbortSignal.timeout(7000) });
      }
      assert(queue.length, `Socket ${url} closed before next frame (state ${socket.readyState})`);
      return queue.shift();
    },
  };
}

const command = (requestId, baseTx, ...edits) => ({ requestId, baseTx, ctx: context, edits });
const wrongDigest = revision => ({ ...revision, digest: "0".repeat(64) });
const timeout = 120_000;

function expectReopened(probe, interrupted = false) {
  expect(probe.after).not.toBe(probe.before);
  expect(probe.staleError).toMatch(/fixture crash seam/);
  if (interrupted) expect(probe.inFlightError).toMatch(/fixture crash seam/);
}

function applyFrames(rows, frames) {
  const index = new Map(rows.map(row => [canonical([row.relation, row.key]), row]));
  for (const frame of frames) {
    for (const { relation, key, after } of frame.rows) {
      const id = canonical([relation, key]);
      if (after === null) index.delete(id);
      else index.set(id, { relation, key, body: after });
    }
  }
  return [...index.values()].sort((a, b) => Buffer.compare(Buffer.from(a.relation), Buffer.from(b.relation)) ||
    Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
}

it("composes the frozen outbox, FTS5 and hibernating patches in one disk-backed Facet per board", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mayotray-composed-"));
  const sockets = [];
  let server;
  try {
    await stage(dir);
    server = await start(dir);
    const { call } = server;
    const connect = after => {
      const socket = server.socket(after);
      sockets.push(socket);
      return socket;
    };

    const genesis = await call("init");
    await call("target-edit", { command: command("target-seed", "0", set(4, "'Rollup")) });
    const targetBase = await call("state", { which: target });
    const first = command("create-card", "0", set(1, "'Café du Nord"), set(2, "=A1"), set(1, "'Quarterly pipeline", 2));
    expectReopened(await call("edit", { command: first, options: { crash: true } }), true);
    const afterFirst = await call("state");
    expect(afterFirst.head.tx).toBe("1");
    const sourceReceipt = await call("receipt", { id: first.requestId });
    expect(sourceReceipt.tx).toBe("1");
    const [frozen] = await call("pending");
    expect(frozen).toMatchObject({ action: "deliver", sourceRev: afterFirst.head, targetBase: targetBase.head, targetDoc: target });
    expect(JSON.parse(frozen.command)).toEqual(command(frozen.requestId, "1", set(1, "'Café du Nord")));
    expect(await call("edit", { command: first })).toBe(sourceReceipt.result);
    expect(await call("state", { which: target })).toEqual(targetBase);
    expect(await call("receipt", { which: target, id: frozen.requestId })).toBeNull();
    const phrase = await call("search", { query: '"CAFE du NORD"' });
    expect(phrase).toEqual([1, 2].map(col => ({ relation: "cell", key: key(address(col)), text: "Café du Nord" })));
    expect(await call("search", { query: "quar*" })).toHaveLength(1);
    expect(await call("deliver", { delivery: { ...frozen, targetBase: wrongDigest(frozen.targetBase) } }))
      .toEqual({ kind: "conflict", head: targetBase.head });
    expect(await call("receipt", { which: target, id: frozen.requestId })).toBeNull();

    expectReopened(await call("crash-target", { delivery: frozen }), true);
    const targetReceipt = await call("receipt", { which: target, id: frozen.requestId });
    expect(targetReceipt.tx).toBe("2");
    const { head: deliveredRevision } = await call("state", { which: target });
    expect(await call("pending")).toEqual([frozen]);
    expect(await call("cursor")).toEqual([]);
    await call("target-edit", { command: command("target-advanced", "2", set(4, "'Advance")) });
    const targetActivity = await call("activity", { which: target });
    expect(await call("deliver", { delivery: frozen })).toEqual({
      kind: "applied", receipt: { ...targetReceipt, targetRev: deliveredRevision },
    });
    for (const rewritten of [
      { ...frozen, command: canonical(command(frozen.requestId, "1", set(1, "'changed"))) },
      { ...frozen, targetBase: (await call("state", { which: target })).head,
        command: canonical(command(frozen.requestId, "3", set(1, "'Café du Nord"))) },
    ]) expect(await call("deliver", { delivery: rewritten })).toMatchObject({ code: "RequestMismatch" });
    expect(await call("drain")).toEqual({ acknowledged: 1, blocked: null });
    expect(await call("pending")).toEqual([]);
    expect(await call("ack", { receipt: targetReceipt })).toBe("duplicate");
    expect(await call("activity", { which: target })).toEqual(targetActivity);
    expect(await call("receipt", { which: target, id: frozen.requestId })).toEqual(targetReceipt);
    expect(await call("lag")).toEqual([]);

    const beforeRollback = await call("image");
    const bad = command("rollback", "1", set(1, "'Discard this"));
    expect(await call("edit", { command: bad, options: { constraint: true } })).toMatchObject({
      code: "CommitUnknown", cause: expect.stringMatching(/SQLITE_CONSTRAINT_PRIMARYKEY/),
    });
    expect(await call("state")).toEqual(afterFirst);
    expect(await call("image")).toEqual(beforeRollback);
    expect(await call("pending")).toEqual([]);
    expect(await call("receipt", { id: bad.requestId })).toBeNull();

    const a = connect(genesis.head);
    const firstFrame = await a.next();
    expect(firstFrame).toMatchObject({ type: "patch", tx: "1", revision: afterFirst.head });
    expect(applyFrames(genesis.rows, [firstFrame])).toEqual(afterFirst.rows);
    expect(await a.next()).toEqual({ type: "ready", revision: afterFirst.head });
    const b = connect(afterFirst.head);
    expect(await b.next()).toEqual({ type: "ready", revision: afterFirst.head });
    const warmBoot = await call("boot");
    await delay(11_500);
    const second = command("wake", "1", set(1, "'Málaga Central"));
    a.send(second);
    const secondFrame = await a.next();
    expect(secondFrame).toMatchObject({ type: "patch", tx: "2" });
    expect(await b.next()).toEqual(secondFrame);
    const woke = await a.next();
    expect(woke.type).toBe("result");
    expect(woke.boot).not.toBe(warmBoot);
    a.send(second);
    expect(await a.next()).toEqual(woke);
    const atSecond = await call("state");
    expect(atSecond.head).toEqual(secondFrame.revision);
    expect(await call("search", { query: '"malaga central"' })).toHaveLength(2);
    expect(await call("search", { query: "cafe" })).toEqual([]);

    const [secondDelivery] = await call("pending");
    const secondReceipt = (await call("deliver", { delivery: secondDelivery })).receipt;
    expect(await call("pending")).toEqual([secondDelivery]);
    b.close();

    await call("edit", { command: command("remove-title", "2", set(1, ""), set(2, "")), options: { skipLink: true } });
    const third = await a.next();
    expect(third).toMatchObject({ type: "patch", tx: "3" });
    expect(third.rows.filter(row => row.after === null).map(row => row.key)).toEqual([key(address(1)), key(address(2))]);
    expect(await call("search", { query: "malaga OR central" })).toEqual([]);
    expect(await call("lag")).toMatchObject([{ lag: "2", lastApplied: { sourceRev: afterFirst.head, targetTx: "2" } }]);
    const [gap] = await call("gap");
    expect(gap).toMatchObject({ action: "fullResync", sourceRev: third.revision, targetBase: { tx: "4" } });
    expect(await call("gap")).toEqual([gap]);
    const gapReceipt = (await call("deliver", { delivery: gap })).receipt;
    expect(await call("gap")).toEqual([gap]);
    expect(await call("ack", { receipt: gapReceipt })).toMatchObject({ code: "OutOfOrderDelivery" });
    expect(await call("pending")).toEqual([secondDelivery, gap]);
    expect(await call("ack", { receipt: secondReceipt })).toBe("acknowledged");
    expect(await call("ack", { receipt: gapReceipt })).toBe("acknowledged");
    expect(await call("lag")).toEqual([]);

    await call("edit", { command: command("old-card", "3", set(1, "'Old card")) });
    const fourth = await a.next();
    const [old] = await call("pending");
    const oldReceipt = (await call("deliver", { delivery: old })).receipt;
    await call("edit", { command: command("new-card", "4", set(1, "'New card")) });
    const fifth = await a.next();
    const [, current] = await call("pending");
    const currentReceipt = (await call("deliver", { delivery: current })).receipt;
    expect(await call("ack", { receipt: currentReceipt })).toMatchObject({ code: "OutOfOrderDelivery" });
    expect(await call("cursor")).toMatchObject([{ lastApplied: { sourceRev: third.revision, targetTx: "5" } }]);
    expect(await call("pending")).toEqual([old, current]);
    expect(await call("ack", { receipt: oldReceipt })).toBe("acknowledged");
    expect(await call("ack", { receipt: currentReceipt })).toBe("acknowledged");
    expect(await call("ack", { receipt: oldReceipt })).toBe("duplicate");
    const cursor = await call("cursor");
    expect(cursor).toMatchObject([{ lastApplied: { sourceRev: fifth.revision, targetTx: "7" } }]);

    await call("revert", { command: { requestId: "revert-card", baseTx: "5", tx: "1", ctx: context } });
    const sixth = await a.next();
    expect(sixth).toMatchObject({ type: "patch", tx: "6" });
    expect(await call("cursor")).toEqual(cursor);
    expect(await call("pending")).toEqual([]);
    expect(await call("lag")).toMatchObject([{ lag: "1", lastApplied: cursor[0].lastApplied }]);
    const [stale] = await call("gap");
    await call("target-edit", { command: command("race", "7", set(4, "'Race")) });
    const blocked = await call("drain");
    expect(blocked).toMatchObject({ acknowledged: 0, blocked: { delivery: stale, head: { tx: "8" } } });
    expect(await call("receipt", { which: target, id: stale.requestId })).toBeNull();
    expect(await call("pending")).toEqual([stale]);
    const final = await call("state");
    expect(await call("search", { query: '"cafe du nord"' })).toEqual(phrase);
    expect(await call("search", { query: '"new card"' })).toEqual([]);
    expectReopened(await call("abort"));
    const cold = await call("image");
    expect(cold).toEqual(beforeRollback);
    expect(cold.rows).toHaveLength(3);
    expect(cold.postings).toHaveLength(8);
    await call("damage-search");
    expect(await call("image")).not.toEqual(cold);
    expect(await call("rebuild")).toEqual(cold);
    expect(await call("cursor")).toEqual(cursor);
    expect(await call("catchup", { after: atSecond.head, limit: 3 })).toMatchObject({ code: "ResyncRequired" });
    expect(await call("catchup", { after: wrongDigest(atSecond.head) })).toMatchObject({ code: "ResyncRequired" });
    const verification = (await call("activity")).catchUpVerifications;
    const resumed = connect(atSecond.head);
    const frames = [third, fourth, fifth, sixth];
    for (const frame of frames) expect(await resumed.next()).toEqual(frame);
    expect(await resumed.next()).toEqual({ type: "ready", revision: final.head });
    expect((await call("activity")).catchUpVerifications).toBe(verification + 1);
    expect(applyFrames(atSecond.rows, frames)).toEqual(final.rows);

    const exported = await call("export");
    expect(exported).toEqual({ rendered: true, data: canonical(final.rows) });
    sockets.forEach(socket => socket.close());
    await server.stop();
    server = undefined;
    server = await start(dir);
    expect(await server.call("export")).toEqual({ ...exported, rendered: false });
    expect(await server.call("state")).toEqual(final);
    expect(await server.call("image")).toEqual(cold);
    expect(await server.call("pending")).toEqual([stale]);
  } finally {
    sockets.forEach(socket => socket.close());
    await server?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, timeout);

it("requires resync when a Facet compacts between floor and range RPCs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mayotray-rpc-floor-"));
  let server;
  try {
    await stage(dir);
    server = await start(dir);
    const { call } = server;
    const { head: before } = await call("init");
    await call("edit", { command: command("new-title", "0", set(1, "'Title")) });
    const { head } = await call("state");
    expect(await call("catchup", { after: before })).toMatchObject({ head, patches: [{ revision: head }] });
    expect(await call("catchup-compacting", { after: before })).toMatchObject({ code: "ResyncRequired" });
    expect(await call("catchup", { after: head })).toEqual({ head, patches: [] });
  } finally {
    await server?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, timeout);

it.each(["shared target", "outside edit", "concurrent drain", "multiple source commits"])(
  "rebases stale envelopes on a %s and commits every delivery exactly once",
  async scenario => {
    const dir = await mkdtemp(join(tmpdir(), "mayotray-rebase-"));
    let server;
    try {
      await stage(dir);
      server = await start(dir);
      const { call } = server;
      await call("init");
      const initial = (await call("state", { which: target })).head;
      if (scenario === "shared target") {
        await call("register", { link: {
          ...spec, id: "subtitle-to-rollup",
          source: { doc: source, element: { sheetCell: address(2) } },
          target: { doc: target, element: { sheetCell: address(2) } },
        } });
      }
      const edits = [set(1, "'First")];
      if (scenario === "shared target") edits.push(set(2, "'Subtitle"));
      await call("edit", { command: command("first", "0", ...edits) });
      if (scenario === "outside edit") await call("target-edit", { command: command("outside", "0", set(4, "'Outside")) });
      if (scenario === "concurrent drain") expect(await call("drain")).toEqual({ acknowledged: 1, blocked: null });
      const second = scenario === "concurrent drain" || scenario === "multiple source commits";
      if (second) await call("edit", {
        command: command("second", "1", set(1, "'Second")),
        options: { targetBase: initial },
      });
      const { blocked } = await call("drain");
      expect(blocked).toMatchObject({ head: { tx: "1" }, delivery: { targetBase: initial } });
      const { delivery: stale, head } = blocked;
      expect(await call("receipt", { which: target, id: stale.requestId })).toBeNull();
      const fresh = await call("rebase", { id: stale.requestId, options: {
        targetBase: head, command: canonical({ ...JSON.parse(stale.command), baseTx: head.tx }),
      } });
      expect(fresh).toMatchObject({ requestId: stale.requestId, sourceRev: stale.sourceRev, targetBase: head });
      expect(await call("abort")).toHaveProperty("after");
      expect(await call("pending")).toEqual([fresh]);
      expect(await call("deliver", { delivery: stale })).toEqual({ kind: "conflict", head });

      const applied = await call("deliver", { delivery: fresh });
      expect(applied).toMatchObject({ kind: "applied", receipt: { tx: "2" } });
      expect(await call("pending")).toEqual([fresh]);
      expect(await call("drain")).toEqual({ acknowledged: 1, blocked: null });
      expect(await call("deliver", { delivery: fresh })).toEqual(applied);
      expect(await call("pending")).toEqual([]);
      expect(await call("lag")).toEqual([]);
      const result = await call("state", { which: target });
      expect(result.head.tx).toBe("2");
      const value = col => JSON.parse(result.rows.find(row => row.relation === "cell" && row.key === key(address(col))).body).value;
      expect(value(1)).toEqual(["text", second ? "Second" : "First"]);
      if (scenario === "shared target") expect(value(2)).toEqual(["text", "Subtitle"]);
      if (scenario === "outside edit") expect(value(4)).toEqual(["text", "Outside"]);
    } finally {
      await server?.stop();
      await rm(dir, { recursive: true, force: true });
    }
  },
  timeout,
);

it("settles a Cut after workerd restart with persisted observations and the exact delivered target revision", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mayotray-cut-"));
  let server;
  try {
    await stage(dir);
    server = await start(dir);
    const { call } = server;
    const { head: genesis, rows } = await call("init");
    expect(rows.some(row => row.relation === "cell")).toBe(false);
    const unrelated = {
      ...spec, id: "notes-to-rollup",
      source: { doc: source, element: { sheetCell: address(3) } },
      target: { doc: target, element: { sheetCell: address(3) } },
    };
    expect(await call("register", { link: unrelated })).toBe(true);
    const observation = { linkId: unrelated.id, sourceRev: genesis, changes: [] };
    const observed = await call("observe", { observation });
    expect(observed).toMatchObject([{ linkId: unrelated.id, observedThrough: genesis, lastApplied: null }]);
    expect(await call("observe", { observation })).toEqual(observed);

    await call("edit", { command: command("title", "0", set(1, "'Title")), options: { observe: [unrelated.id] } });
    const { head: sourceOne } = await call("state");
    const staged = await call("pending");
    expect(staged.map(delivery => delivery.linkId)).toEqual([spec.id]);
    const [delivery] = staged;
    const received = await call("deliver", { delivery });
    const { head: deliveredRevision } = await call("state", { which: target });
    expect(received).toMatchObject({ kind: "applied", receipt: { targetRev: deliveredRevision } });
    await call("target-edit", { command: command("advance-target", deliveredRevision.tx, set(4, "'Later")) });
    expect((await call("state", { which: target })).head.tx).toBe("2");
    expect(await call("drain")).toEqual({ acknowledged: 1, blocked: null });

    const beforeRollback = await call("cursor");
    const second = command("non-overlapping", sourceOne.tx, set(2, "'Independent"));
    const options = { observe: [spec.id, unrelated.id] };
    expect(await call("edit", { command: second, options: { ...options, constraint: true } }))
      .toMatchObject({ code: "CommitUnknown" });
    expect(await call("cursor")).toEqual(beforeRollback);
    expect((await call("state")).head).toEqual(sourceOne);
    await call("edit", { command: second, options });
    const { head: sourceTwo } = await call("state");
    expect(sourceTwo.tx).toBe("2");
    const boot = await call("boot");

    await server.stop();
    server = undefined;
    server = await start(dir);
    expect(await server.call("boot")).not.toBe(boot);
    expect(await server.call("pending")).toEqual([]);
    expect(await server.call("cursor")).toMatchObject([
      { linkId: unrelated.id, observedThrough: sourceTwo, lastApplied: null },
      { linkId: spec.id, observedThrough: sourceTwo, lastApplied: { sourceRev: sourceOne, targetRev: deliveredRevision } },
    ]);
    expect(await server.call("deliver", { delivery })).toEqual(received);
    expect(await server.call("ack", { receipt: received.receipt })).toBe("duplicate");
    const pin = (doc, { tx, digest }) => ({ doc, tx, digest });
    const check = revision => server.call("cut", { members: [pin(source, sourceTwo), pin(target, revision)] });
    expect(await check(wrongDigest(deliveredRevision))).toEqual({
      blockers: [{ linkId: spec.id, reason: "digestMismatch" }], consistent: false, settled: false,
    });
    expect(await check(deliveredRevision)).toEqual({ blockers: [], consistent: true, settled: true });
  } finally {
    await server?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, timeout);
