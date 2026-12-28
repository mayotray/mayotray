import { expect, it, vi } from "vitest";
import { codeMode } from "../src/code-mode.js";
import { runScenario } from "../src/run.js";

it("publishes an audited pinned artifact and refuses an overlapping batch atomically", async () => {
  const { report, artifact } = await runScenario();
  expect(report.execution).toMatchObject([{ clean: true }, { verified: true, rows: [{ grade: "re-execute" }] }]);
  expect(report.deliverable.artifact.losses).toContainEqual(expect.objectContaining({ code: "RecurrenceMaterialized" }));
  expect(report.batch.refused).toMatchObject({ status: "refused", audit: { clean: false } });
  expect(new TextDecoder().decode(artifact)).toMatch(/^BEGIN:VCALENDAR\r\n/);
});

it("bounds Code Mode and authorizes the entire read-only program before any call", async () => {
  const inspect = vi.fn(async () => ({ clean: true }));
  const { execute, search } = codeMode([{
    name: "demo.audit", mode: "inspect", description: "Audit this demonstration",
    inputSchema: { type: "object" }, outputSchema: { type: "object" },
  }], new Map([["demo.audit", inspect]]));
  expect(search("audit demonstration")).toHaveLength(1);
  expect(() => search("a".repeat(129))).toThrow("InvalidSearch");
  await expect(execute(JSON.stringify(["demo.audit", "demo.apply"]))).rejects.toThrow("CapabilityDenied");
  await expect(execute(JSON.stringify(Array.from({ length: 5 }, () => "demo.audit")))).rejects.toThrow("ProgramLimit");
  await expect(execute(JSON.stringify([{ op: "readFile", path: "secret" }]))).rejects.toThrow("CapabilityDenied");
  expect(inspect).not.toHaveBeenCalled();
  await expect(execute(JSON.stringify(["demo.audit"]))).resolves.toEqual([{ clean: true }]);
  expect(inspect).toHaveBeenCalledOnce();
});
