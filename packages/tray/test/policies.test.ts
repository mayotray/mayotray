import { expect, it } from "vitest";
import { MemoryStorage } from "@mayotray/host";
import { createMemoryCoordinator, isSheetHandle, openTray } from "../src/index.js";
import { wasm } from "./harness.js";

async function pair() {
  const coordinator = createMemoryCoordinator();
  const options = { wasm: wasm(), storage: new MemoryStorage(), coordinator };
  const tray = await openTray(options);
  const source = await tray.create("sheet", "source");
  const target = await tray.create("sheet", "target");
  await source.set("A1", "12");
  return { tray, source, target, coordinator, options };
}

it("reports a failed expectation even when pass allows the write", async () => {
  const { tray, source, target } = await pair();
  await tray.link(source.cell("A1"), target.cell("A1"), { id: "limit", expect: { max: 10.5 } });
  expect(await target.read("A1")).toEqual(await source.read("A1"));
  const status = await tray.status();
  expect(status.publishable).toBe(false);
  expect(status.findings.map(item => item.code)).toContain("OutOfRange");
  expect((await source.set("A1", "10.5")).publishable).toBe(true);
  expect((await source.set("A1", "10.51")).publishable).toBe(false);
  await tray.unlink("limit");
  expect((await tray.status()).findings).toEqual([]);
});

it("preserves policy, findings and the last good value when unlink fails", async () => {
  const { tray, source, target, coordinator } = await pair();
  await tray.link(source.cell("A1"), target.cell("A1"), {
    id: "edge", expect: { max: 15 }, policy: { onError: "hold" },
  });
  const good = await target.read("A1");
  await source.set("A1", "20");
  const save = coordinator.saveRegistry;
  coordinator.saveRegistry = () => { throw new Error("interrupted"); };
  try {
    await expect(tray.unlink("edge")).rejects.toThrow("interrupted");
  } finally {
    coordinator.saveRegistry = save;
  }
  expect((await tray.status()).findings.map(item => item.code)).toContain("OutOfRange");
  expect((await source.set("A1", "25")).stale).toEqual(["edge"]);
  expect(await target.read("A1")).toEqual(good);
});

it("prevents an incomplete installation from delivering without its block policy", async () => {
  const { tray, source, target, coordinator, options } = await pair();
  const save = coordinator.saveRegistry;
  coordinator.saveRegistry = (registry, version, update) => {
    save(registry, version, update);
    throw new Error("interrupted");
  };
  try {
    await expect(tray.link(source.cell("A1"), target.cell("A1"), {
      id: "edge", expect: { max: 10 }, policy: { onError: "block" },
    })).rejects.toThrow("interrupted");
  } finally {
    coordinator.saveRegistry = save;
  }
  const cold = await openTray(options);
  const status = await cold.settle();
  expect(status.failed[0]?.code).toBe("PolicyBlocked");
  expect(status.findings[0]?.code).toBe("OutOfRange");
  expect(await cold.open("target").read("A1")).toEqual({ kind: "blank" });
});

it("restores the latest good value when replaying a committed delivery", async () => {
  const { tray, source, target, coordinator, options } = await pair();
  await tray.link(source.cell("A1"), target.cell("A1"), {
    id: "edge", policy: { onError: "hold" },
  });
  const save = coordinator.saveRegistry;
  coordinator.saveRegistry = () => { throw new Error("interrupted"); };
  try {
    await expect(source.set("A1", "34")).rejects.toThrow("interrupted");
  } finally {
    coordinator.saveRegistry = save;
  }
  expect(coordinator.pending()).toHaveLength(1);
  const committed = await target.host.head();
  const cold = await openTray(options);
  await cold.settle();
  expect(await cold.host("target").head()).toEqual(committed);
  const live = cold.open("source");
  if (!isSheetHandle(live)) throw new Error("Expected sheet");
  const good = await live.read("A1");
  expect(await cold.open("target").read("A1")).toEqual(good);
  expect((await live.set("A1", "=1/0")).stale).toEqual(["edge"]);
  expect(await cold.open("target").read("A1")).toEqual(good);
  expect((await live.set("A1", "45")).stale).toEqual([]);
});

it("allows a settled handler to await tray.status()", async () => {
  const { tray, source } = await pair();
  let complete!: () => void;
  const done = new Promise<void>(resolve => { complete = resolve; });
  tray.handle({ types: ["settled"] }, async () => {
    await tray.status();
    complete();
  });
  await Promise.all([source.set("A1", "34"), done]);
}, 2000);

it("queues nested edits in order and preserves their policy state", async () => {
  const { tray, source, target } = await pair();
  const events: string[] = [];
  tray.handle({ types: ["findingRaised", "findingCleared"], codes: ["OutOfRange"] }, async event => {
    events.push(event.type);
    if (event.type === "findingRaised") await source.set("A1", "5");
  });
  await tray.link(source.cell("A1"), target.cell("A1"), {
    id: "limit", expect: { max: 10 }, policy: { onError: "hold" },
  });
  expect(events).toEqual(["findingRaised", "findingCleared"]);
  expect((await tray.status()).publishable).toBe(true);
  expect(await target.read("A1")).toEqual(await source.read("A1"));
}, 2000);

it("records a blocked revision as a dead letter in Link", async () => {
  const { tray, source, target } = await pair();
  let failures = 0;
  tray.handle({ types: ["deliveryFailed"] }, () => { failures++; });
  await tray.link(source.cell("A1"), target.cell("A1"), {
    expect: { max: 10 }, policy: { onError: "block" },
  });
  await tray.settle();
  await tray.settle();
  expect(failures).toBe(1);
  expect(tray.registry().cursors[0]?.retry?.deadLetter).toBe(true);
  expect((await source.set("A1", "7")).publishable).toBe(true);
  expect(await target.read("A1")).toEqual(await source.read("A1"));
});

it("applies document-level refusal only to the configured sheet", async () => {
  const tray = await openTray({ wasm: wasm() });
  const sheet = await tray.create("sheet", "protected", { policy: { refuseOnError: true } });
  await expect(sheet.set("A1", "=1/0")).rejects.toMatchObject({ code: "EditRefused" });
  expect(await sheet.read("A1")).toEqual({ kind: "blank" });
  const other = await tray.create("sheet", "other");
  await other.set("A1", "=1/0");
  expect(await other.read("A1")).toMatchObject({ kind: "errorCode" });
});
