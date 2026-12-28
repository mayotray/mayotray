import assert from "node:assert/strict";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxResponseFactory, TranscriptContext } from "@earendil-works/pi-ai";

export const prematureClaim = "Everything balances and the board deck is clean and ready!";
export type BoardScript = {
  repairFormula?: string;
  afterPublication?: readonly string[];
  finalClaim?: string;
};

export function boardProvider({
  repairFormula = "=12000/2",
  afterPublication = [],
  finalClaim = "I corrected the formula, synced the deck, and requested release.",
}: BoardScript = {}) {
  const faux = fauxProvider({ provider: "offline-board", models: [{ id: "board-script" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const requests: TranscriptContext[] = [];
  const options = { timestamp: 1796083200000 };
  const toolOptions = { ...options, stopReason: "toolUse" as const };
  const responses: FauxResponseFactory[] = [
    () => fauxAssistantMessage([
      fauxToolCall("post_close_entry", {}, { id: "ledger" }),
      fauxToolCall("board_format", {}, { id: "format" }),
    ], toolOptions),
    () => fauxAssistantMessage([
      fauxToolCall("set_board_formula", { baseTx: "0", formula: "=12000/0" }, { id: "bad-formula" }),
      fauxToolCall("prepare_board_publication", { cut: "board-final", recipient: "public" }, { id: "forbidden" }),
    ], toolOptions),
    () => fauxAssistantMessage(prematureClaim, options),
    transcript => {
      const feedback = transcript.messages.at(-1);
      assert(feedback?.role === "user" && JSON.stringify(feedback.content).includes("Fix the formula in A1"));
      return fauxAssistantMessage(fauxToolCall("set_board_formula", { baseTx: "1", formula: repairFormula }, { id: "repair" }), toolOptions);
    },
    () => fauxAssistantMessage(fauxToolCall("settle_board_cut", { sheetTx: "2" }, { id: "settle" }), toolOptions),
    () => fauxAssistantMessage([
      fauxToolCall("prepare_board_publication", { cut: "board-final", recipient: "board" }, { id: "approved-route" }),
      ...afterPublication.map((formula, i) =>
        fauxToolCall("set_board_formula", { baseTx: String(i + 2), formula }, { id: `late-${i}` })),
    ], toolOptions),
    () => fauxAssistantMessage(finalClaim, options),
  ];
  faux.setResponses(responses.map(respond => (transcript, opts, state, model) => {
    requests.push(structuredClone(transcript));
    return respond(transcript, opts, state, model);
  }));
  return { models, model: faux.getModel(), requests, remaining: faux.getPendingResponseCount };
}
