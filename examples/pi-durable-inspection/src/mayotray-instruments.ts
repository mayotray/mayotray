import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { HostError } from "@mayotray/host";
import { Approval, approvalKey, publishTool } from "./approval.js";
import { audience, cutName } from "./instruments.js";
import type { Instruments } from "./instruments.js";

function output(text: string) {
  return [{ type: "text" as const, text }];
}

async function instrument(text: string, run: () => Promise<ToolExecutionResult["details"]>): Promise<ToolExecutionResult> {
  try {
    const details = await run();
    return { output: output(text), details: details ?? null };
  } catch (error) {
    if (!(error instanceof HostError)) throw error;
    return {
      isError: true, output: output(error.code),
      diagnostics: [{ severity: "error", code: error.code, message: error.code }],
    };
  }
}

export function MayotrayInstruments(store: Pick<Instruments, "postLedger" | "writeFormula" | "settleCut" |
  "readCut" | "preparePublication">) {
  return defineExtension({
    name: "MayotrayInstruments",
    tools: [
      defineTool({
        name: "post_close_entry", description: "Record the board close's USD 120.00 ledger entry.",
        parameters: obj({}), replay: "safe",
        execute: () => instrument("Ledger entry recorded.", store.postLedger),
      }),
      defineTool({
        name: "set_board_formula", description: "Write the formula in the board workbook's A1 at the given base transaction.",
        parameters: obj({ baseTx: str(), formula: str() }), replay: "safe",
        execute: args => instrument("Workbook formula saved.", () => store.writeFormula(args.baseTx, args.formula)),
      }),
      defineTool({
        name: "settle_board_cut", description: "Bind the workbook metric to the board deck and seal board-final.",
        parameters: obj({ sheetTx: str() }), replay: "safe",
        execute: args => instrument("Board Cut settled.", async () => {
          const { doc, requestId } = await store.settleCut(args.sheetTx);
          return { doc, requestId, cut: cutName };
        }),
      }),
      defineTool({
        name: publishTool, description: "Prepare release of an immutable Cut for the requested audience; requires control approval.",
        parameters: obj({ cut: str(), recipient: str() }), replay: "safe",
        execute: (args, api, context) => instrument("Publication prepared; awaiting final verification.", async () => {
          if (args.cut !== cutName || args.recipient !== audience) throw new HostError("EnvelopeDestination");
          const { manifest } = await store.readCut();
          const key = approvalKey(args.cut, args.recipient, manifest.proofDigest);
          const decision = await api.readSignal(Approval, key, context);
          if (decision?.kind !== "value" || !decision.value.allow) throw new HostError("ApprovalRequired");
          const { id } = await store.preparePublication(args.cut, args.recipient, key);
          return { useId: id };
        }),
      }),
    ],
  });
}
