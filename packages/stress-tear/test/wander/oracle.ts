import { deepStrictEqual } from "node:assert/strict";
import type { Ctx } from "@mayotray/host";

export type Move = readonly [op: number, a: number, b: number, c: number];
export type Scenario = { start(plant: boolean): (move: Move) => void };
export const ctx: Ctx = { clockMs: "0", seed: "17", timeZone: "UTC", tzVersion: "2026e" };

export class Drift extends Error {
  constructor(readonly check: string, cause: unknown) {
    super(check, { cause });
  }
}

export function same(label: string, live: unknown, cold: unknown): void {
  try {
    deepStrictEqual(live, cold);
  } catch (cause) {
    throw new Drift(label, cause);
  }
}
