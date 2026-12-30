import { expect, it } from "vitest";
import { canonical } from "@mayotray/host";
import { loadLinkWasm } from "@mayotray/link/node";
import { createWasmLinkPort, SqliteLinkOutbox } from "../src/index.js";
import { nodeSqlite } from "./node-sqlite.js";

const link = createWasmLinkPort({ wasm: loadLinkWasm() });
const element = { sheetCell: { sheetId: 1, row: 1, col: 1 } };
const revision = (tx, digit) => ({ tx, digest: digit.repeat(64), engine: "test/1" });
function setup(backend) {
  const outbox = new SqliteLinkOutbox(backend, link);
  for (const id of ["a", "b"]) outbox.addLink({
    id, enabled: true, mode: "push", transform: "",
    source: { doc: "s", element }, target: { doc: "t", element },
  });
  const stage = (sourceRev, targetBase) => outbox.stage("s", sourceRev, {
    gap: true, freeze: ({ requestId }) => ({ targetBase, command: canonical({ requestId, baseTx: targetBase.tx }) }),
  });
  return { outbox, stage };
}

function receipt({ requestId }, value) {
  return { requestId, tx: value.tx, fingerprint: "f".repeat(64), result: canonical({ ok: true, value }) };
}

it("leaves the second receipt pending when two links disagree about the same target revision", () => {
  const { db, backend } = nodeSqlite();
  const { outbox, stage } = setup(backend);
  const [a, b] = stage(revision("1", "a"), revision("0", "0"));
  expect(outbox.acknowledge("s", receipt(a, revision("1", "b")))).toBe("acknowledged");
  const before = outbox.registry("s");
  expect(() => outbox.acknowledge("s", receipt(b, revision("1", "c"))))
    .toThrow(expect.objectContaining({ code: "RevisionMismatch" }));
  expect(outbox.registry("s")).toEqual(before);
  expect(outbox.pending("s")).toEqual([b]);
  db.close();
});

it("orders replies by source transaction within each link, not by RPC arrival or other links", () => {
  const { db, backend } = nodeSqlite();
  const { outbox, stage } = setup(backend);
  const [a1, b1] = stage(revision("2", "a"), revision("0", "0"));
  const [a2, b2] = stage(revision("10", "d"), revision("1", "b"));
  const later = receipt(a2, revision("2", "c"));
  expect(() => outbox.acknowledge("s", later)).toThrow(expect.objectContaining({ code: "OutOfOrderDelivery" }));
  expect(outbox.registry("s").cursors).toEqual([]);
  expect(outbox.pending("s")).toEqual([a1, b1, a2, b2]);
  expect(outbox.acknowledge("s", receipt(a1, revision("1", "b")))).toBe("acknowledged");
  expect(outbox.acknowledge("s", later)).toBe("acknowledged");
  expect(outbox.acknowledge("s", later)).toBe("duplicate");
  expect(outbox.pending("s")).toEqual([b1, b2]);
  db.close();
});
