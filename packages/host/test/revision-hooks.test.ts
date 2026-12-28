import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { canonical, runRevisionHooks } from "../src/index.js";
import type { WasmEngine } from "../src/index.js";

it("runs only revision-stamped hooks against the exact committed canonical state", async () => {
  const state = { engine: "mayotray.custom/1", tx: "19", count: 2 };
  const committedBytes = canonical(state);
  const revision = { engine: state.engine, tx: state.tx, digest: createHash("sha256").update(committedBytes).digest("hex") };
  const diff = { changedInputs: [{ id: "a" }], recomputedDependents: [{ id: "b" }] };
  const input = { sourceDoc: "my-doc", state, diff, revision };
  const response = { v: 1, ok: true, value: { index: ["a", "b"], revision } } as const;
  const run = vi.fn<WasmEngine["run"]>(() => response);
  const engine: WasmEngine = {
    info: {
      abi: 1, kit: "custom", schema: 1, capabilities: [],
      hooks: [{ op: "afterRevision", phase: "revision-stamped" }, { op: "later", phase: "future" }],
    },
    run,
  };
  expect(await runRevisionHooks(engine, input)).toEqual([{ op: "afterRevision", response }]);
  expect(run).toHaveBeenCalledExactlyOnceWith({ v: 1, op: "afterRevision", ...input });
  expect(canonical(state)).toBe(committedBytes);
  expect(committedBytes).not.toContain(revision.digest);
  const tampered = [{ ...revision, tx: "20" }, { ...revision, engine: "mayotray.foreign/1" }, { ...revision, digest: "0".repeat(64) }];
  for (const wrongRevision of tampered) {
    await expect(runRevisionHooks(engine, { ...input, revision: wrongRevision })).rejects.toMatchObject({ code: "InvalidRequest" });
  }
  expect(run).toHaveBeenCalledTimes(1);
  expect(await runRevisionHooks({ ...engine, info: { abi: 1, schema: 1, engine: "mayotray.legacy/1" } }, input)).toEqual([]);
  expect(run).toHaveBeenCalledTimes(1);
});
