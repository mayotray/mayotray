import assert from "node:assert/strict";
import type { HostCommand, StepResult } from "@mayotray/pipeline";

export type Dispatch = (command: HostCommand) => Promise<StepResult>;
export type Completion = { command: HostCommand; result: StepResult };

type WorkflowStep = {
  do(name: string, task: () => Promise<StepResult>): Promise<StepResult>;
  sleepUntil(name: string, when: Date): Promise<void>;
};

function awake(command: HostCommand): StepResult {
  return { commandId: command.commandId, ok: true, atUtc: command.wakeAtUtc };
}

export function cloudflare(step: WorkflowStep, send: Dispatch): Dispatch {
  return async command => {
    if (command.kind === "action") return step.do(command.idempotencyKey, () => send(command));
    await step.sleepUntil(command.idempotencyKey, new Date(command.wakeAtUtc));
    return awake(command);
  };
}

export function temporal(history: Completion[], activity: Dispatch, timer: (atUtc: number) => Promise<void>): Dispatch {
  let cursor = 0;
  return async command => {
    const recorded = history[cursor++];
    if (recorded) {
      assert.deepEqual(command, recorded.command, "Workflow diverged from event history");
      return recorded.result;
    }
    if (command.kind !== "action") await timer(command.wakeAtUtc);
    const result = command.kind === "action" ? await activity(command) : awake(command);
    history.push({ command, result });
    return result;
  };
}

export function piDurable(receipts: Map<string, Completion>, dispatch: Dispatch): Dispatch {
  function onYield(command: HostCommand) {
    for (const { value } of command.payload) {
      if (value.kind === "errorCode") throw new Error(`Refused before dispatch: ${value.value}`);
    }
  }

  return async command => {
    onYield(command);
    const receipt = receipts.get(command.idempotencyKey);
    if (receipt) {
      assert.deepEqual(command, receipt.command, "Outbox key reused for different input");
      return receipt.result;
    }
    const result = await dispatch(command);
    receipts.set(command.idempotencyKey, { command, result });
    return result;
  };
}
