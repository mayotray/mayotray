import type { HostCommand, StepResult } from "@mayotray/pipeline";
import { expect, it, vi } from "vitest";
import { piDurable, temporal } from "../src/adapters.js";

const key = "order-42/notify/1/action";
const command: HostCommand = {
  nodeId: "notify", commandId: key, idempotencyKey: key, kind: "action", target: "https://example.invalid/tasks",
  method: "POST", wakeAtUtc: 0, payload: [{ key: "label", value: { kind: "text", value: "#DIV/0!" } }],
};
const result: StepResult = { commandId: key, ok: true, atUtc: 1_200 };

it("inspects typed errors before dispatch, without treating ordinary text as a refusal", async () => {
  const send = vi.fn(async () => result);
  const drain = piDurable(new Map(), send);
  await expect(drain({
    ...command, payload: [...command.payload, { key: "total", value: { kind: "errorCode", value: "#DIV/0!" } }],
  })).rejects.toThrow("Refused before dispatch: #DIV/0!");
  expect(send).not.toHaveBeenCalled();
  await expect(drain(command)).resolves.toEqual(result);
  await expect(drain(structuredClone(command))).resolves.toEqual(result);
  await expect(drain({ ...command, payload: [] })).rejects.toThrow("Outbox key reused");
  expect(send).toHaveBeenCalledOnce();
});

it("rejects divergent Activity inputs on replay before scheduling another effect", async () => {
  const activity = vi.fn(async () => result);
  const timer = vi.fn(async () => {});
  const replay = temporal([{ command, result }], activity, timer);
  await expect(replay({ ...command, method: "DELETE" })).rejects.toThrow("Workflow diverged");
  expect(activity).not.toHaveBeenCalled();
  expect(timer).not.toHaveBeenCalled();
});
