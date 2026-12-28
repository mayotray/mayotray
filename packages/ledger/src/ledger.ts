import { EngineError, HostError, loadEngine } from "@mayotray/host";
import type { Ctx, EngineInfo } from "@mayotray/host";
import { balance, check, diff, explanation, fields, kitId, posting, snapshot, totals } from "./protocol.js";
import { fromRows, toRows } from "./rows.js";
import type {
  AccountQuery, AsOfQuery, Edit, IncomeQuery, Mutation, MutationInput, PositionTotals, Posting,
  ProfitTotals, Report, StateInput, TrialTotals, WasmSource,
} from "./types.js";

export const ledgerWasmUrl = (() => {
  try { return new URL("./wasm/ledger.wasm", import.meta.url); } catch { return undefined; }
})();

export type LedgerOptions = { wasm: WasmSource };
export type LedgerInfo = EngineInfo & { kit: "mayotray.ledger"; schema: 1 };

const capabilities = [
  "accountLedger", "apply", "balanceSheet", "explainBalance", "fork", "incomeStatement", "init", "trialBalance", "validate",
] as const;
type Operation = typeof capabilities[number] | "transition";

export function createLedger({ wasm }: LedgerOptions) {
  const engine = loadEngine(wasm, { kit: kitId });
  const info = engine.info;
  check(capabilities.every(op => info.capabilities.includes(op)));

  function call(op: Operation, input: object): unknown {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.hasOwn(input, "v") || Object.hasOwn(input, "op")) throw new HostError("InvalidRequest");
    let reply;
    try {
      reply = engine.run(Object.defineProperties({ v: 1, op }, Object.getOwnPropertyDescriptors(input)));
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new HostError("InvalidRequest", {}, { cause });
    }
    if (!reply.ok) throw new HostError(reply.code, reply.details);
    return reply.value;
  }

  function genesis(op: "init" | "fork", input: { ctx: Ctx } | StateInput) {
    const result = call(op, input);
    check(fields(result, ["state"]) && snapshot(result.state) && result.state.tx === "0");
    return { state: result.state };
  }

  function report<T>(op: "trialBalance" | "balanceSheet" | "incomeStatement", input: StateInput, amounts: readonly string[]): Report<T> {
    const result = call(op, input);
    check(fields(result, ["rows", "totals", "tx"]) && result.tx === input.state.tx &&
      Array.isArray(result.rows) && result.rows.every(balance) &&
      Array.isArray(result.totals) && result.totals.every(row => totals(row, amounts)));
    return result as Report<T>;
  }

  return {
    info: () => info as LedgerInfo,
    fromRows,
    toRows,
    init: (input: { ctx: Ctx }) => genesis("init", input),
    validate(input: StateInput) {
      const result = call("validate", input);
      check(fields(result, ["tx"]) && result.tx === input.state.tx);
      return { tx: input.state.tx };
    },
    fork: (input: StateInput) => genesis("fork", input),
    apply(input: MutationInput & { edits: readonly Edit[] }): Mutation {
      const result = call("apply", input);
      check(fields(result, ["state", "diff"]) && snapshot(result.state) && diff(result.diff) &&
        input.baseTx === input.state.tx && result.diff.baseTx === input.baseTx &&
        result.diff.tx === result.state.tx && BigInt(result.state.tx) === BigInt(input.baseTx) + 1n);
      return { state: result.state, diff: result.diff };
    },
    transition(input: MutationInput & { target: StateInput["state"] }): never {
      call("transition", input);
      throw new EngineError("EngineProtocol");
    },
    trialBalance: (input: StateInput & AsOfQuery) => report<TrialTotals>("trialBalance", input, ["credits", "debits"]),
    balanceSheet: (input: StateInput & AsOfQuery) =>
      report<PositionTotals>("balanceSheet", input, ["assets", "earnings", "equity", "liabilities"]),
    incomeStatement: (input: StateInput & IncomeQuery) =>
      report<ProfitTotals>("incomeStatement", input, ["expenses", "income", "netIncome"]),
    accountLedger(input: StateInput & AccountQuery): readonly Posting[] {
      const result = call("accountLedger", input);
      check(Array.isArray(result) && result.every(posting));
      return result;
    },
    explainBalance(input: StateInput & AccountQuery) {
      const result = call("explainBalance", input);
      check(explanation(result) && result.tx === input.state.tx && result.account.id === input.accountId);
      return result;
    },
  };
}

export type LedgerClient = ReturnType<typeof createLedger>;
