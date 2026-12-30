import { expect, it } from "vitest";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { compileBuild, MemoryStorage } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createDurableTodos, type Edit } from "@mayotray/todos";
import { loadTodosWasm } from "@mayotray/todos/node";

it("replays a measured checklist edit without writes and notifies just the affected Link bindings", async () => {
  const storage = new MemoryStorage();
  const doc = "field";
  const ctx = { clockMs: "104", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const wasm = compileBuild(loadTodosWasm());
  const open = () => createDurableTodos({ wasm, store: {
    storage, doc, actor: "operator", requireBuild: true, authorize: () => true,
    brain: createBrain({ wasm: loadBrainWasm() }), sampleContext: () => ctx,
  } });
  const client = open();
  const listId = "work";
  const edits: Edit[] = [
    { op: "upsertList", list: { id: listId, name: "Work" } },
    { op: "createTodo", todo: { id: "report", title: "File report", listId, dueAtMs: "100",
      checklist: [{ id: "figures", text: "Verify figures", done: false }] } },
    { op: "createTodo", todo: { id: "call", title: "Call back", listId } },
  ];
  await client.create({ requestId: "new" });
  await client.apply({ requestId: "seed", baseTx: "0", edits });
  const start = await client.pin();
  const change = { requestId: "check", baseTx: start.tx,
    edits: [{ op: "toggleChecklistItem" as const, todoId: "report", itemId: "figures" }] };
  const receipt = await client.apply(change);
  expect(await client.apply(change)).toBe(receipt);
  const end = await client.pin();
  const [entry] = await storage.range(doc, start.tx, end.tx);
  expect(entry!.patch.map(row => [row.relation, row.key])).toEqual([["meta", "[]"], ["todo", '"report"']]);
  expect((await client.tree({ at: start.tx, listId })).nodes[0]?.checklistDone).toBe(0);
  expect((await client.query({ listId, overdueAsOfMs: "103" })).items[0]?.checklist[0]?.done).toBe(true);
  expect((await client.summary({ asOfMs: "103" })).overdue).toBe(1);
  const before = storage.exportBytes();
  const { state, revision } = await client.reexecute(await client.slice(start.tx), { start, end });
  expect(storage.exportBytes()).toEqual(before);
  expect(state).toEqual((await open().snapshot()).state);
  const diff = (await client.changesSince({ tx: start.tx })).changes[0]!.diff;
  const link = createLink({ wasm: loadLinkWasm() });
  const bindings = ["todo/report", "todo/call", "tree/work", "tree/other"].map((key, i) => ({
    id: `binding-${i}`, enabled: true, mode: "push" as const, transform: "",
    source: { doc, element: { named: { namespace: "mayotray.todos", key } } },
    target: { doc: "notes", element: { named: { namespace: "outline", key } } },
  }));
  const { deliveries } = link.plan({ state: link.add(link.init(), bindings), sourceDoc: doc, sourceRev: revision,
    changes: [...diff.changedInputs, ...diff.recomputedDependents] });
  expect(deliveries.map(d => d.link.id).sort()).toEqual(["binding-0", "binding-2"]);
});
