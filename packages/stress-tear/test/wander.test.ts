import { it } from "vitest";
import { facts } from "./wander/facts.js";
import { graph } from "./wander/graph.js";
import { Drift, type Move, type Scenario } from "./wander/oracle.js";
import { search } from "./wander/search.js";
import { sheet } from "./wander/sheet.js";
import { slides } from "./wander/slides.js";
import { table } from "./wander/table.js";

const engines = { sheet, facts, search, table, slides, graph };
const maxSteps = 500;
const plant = process.env.PLANT_BUG === "1";

function boundedInt(value: string, min: number, max: number): number {
  const parsed = Number(value);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Expected integer ${min}..${max}, got ${value}`);
  }
  return parsed;
}

function wander(seed: number, steps: number): Move[] {
  function byte() {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 24;
  }
  return Array.from({ length: steps }, (): Move => [byte(), byte(), byte(), byte()]);
}

function replayToken(engine: string, moves: readonly Move[]): string {
  return `wander1.${engine}.${Buffer.from(moves.flat()).toString("base64url")}`;
}

function decodeReplay(token: string) {
  const [, engine, payload] = /^wander1\.([a-z]+)\.([A-Za-z0-9_-]+)$/.exec(token) ?? [];
  if (!engine || !Object.hasOwn(engines, engine) || !payload) throw new Error("Unrecognized WANDER_REPLAY");
  const bytes = Buffer.from(payload, "base64url");
  if (!bytes.length || bytes.length % 4 !== 0 || bytes.length > maxSteps * 4 ||
      bytes.toString("base64url") !== payload) throw new Error("Invalid WANDER_REPLAY payload");
  const moves = Array.from({ length: bytes.length / 4 }, (_, i): Move =>
    [bytes[4 * i]!, bytes[4 * i + 1]!, bytes[4 * i + 2]!, bytes[4 * i + 3]!]);
  return { engine, moves };
}

function run(scenario: Scenario, moves: readonly Move[]) {
  const step = scenario.start(plant);
  for (const [index, move] of moves.entries()) {
    try {
      step(move);
    } catch (error) {
      return { index, error };
    }
  }
}

function shrink(scenario: Scenario, prefix: Move[], check: string): Move[] {
  let witness = prefix;
  let budget = 160;
  function retainsFailure(moves: Move[]): boolean {
    if (budget-- <= 0 || moves.length === 0) return false;
    const failure = run(scenario, moves);
    return failure?.error instanceof Drift && failure.error.check === check;
  }
  for (let width = Math.max(1, Math.floor(witness.length / 2)); width >= 1 && budget > 0;
    width = Math.floor(width / 2)) {
    for (let at = 0; at + width <= witness.length && budget > 0;) {
      const shorter = witness.slice(0, at).concat(witness.slice(at + width));
      if (retainsFailure(shorter)) {
        witness = shorter;
        at = 0;
      } else at++;
    }
  }
  return witness;
}

const replay = process.env.WANDER_REPLAY === undefined ? undefined : decodeReplay(process.env.WANDER_REPLAY);
const steps = boundedInt(process.env.WANDER_STEPS ?? "64", 1, maxSteps);
const seeds = (process.env.WANDER_SEEDS ?? "42").split(",").map(seed => boundedInt(seed, 1, 0xffff_ffff));

for (const [engine, scenario] of Object.entries(engines)) {
  if (replay && replay.engine !== engine) continue;
  it(`wander ${engine} agrees with a cold rebuild`, { timeout: 120_000 }, () => {
    for (const seed of replay ? [0] : seeds) {
      const moves = replay?.moves ?? wander(seed, steps);
      const failure = run(scenario, moves);
      if (!failure) continue;
      const prefix = moves.slice(0, failure.index + 1);
      const witness = !replay && failure.error instanceof Drift ? shrink(scenario, prefix, failure.error.check) : prefix;
      const token = replayToken(engine, witness);
      const location = replay ? "replay" : `seed=${seed}, step=${failure.index + 1}/${steps}`;
      throw new Error(
        `${engine} ${location}: ${String(failure.error)}; ${witness.length} move(s) ${JSON.stringify(witness)}\n` +
        `WANDER_REPLAY=${token}`,
        { cause: run(scenario, witness)?.error ?? failure.error },
      );
    }
    if (plant) throw new Error(`${engine}: planted invalidation bug was not detected`);
  });
}
