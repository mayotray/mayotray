import { defineExtension, GenerationTask, hook, ToolTask, wrapTool } from "@earendil-works/pi-durable";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { HostError } from "@mayotray/host";
import { Approval, approvalKey, publishTool } from "./approval.js";
import type { InspectionSink } from "./inspection.js";
import { audience, cutName } from "./instruments.js";
import type { Instruments } from "./instruments.js";

export function EnvelopeAndInspection(
  store: Pick<Instruments, "commitFor" | "inspect" | "readCut" | "readUse">,
  sink: InspectionSink,
  release: () => boolean,
  utility: ToolRegistration,
) {
  return defineExtension({
    name: "EnvelopeAndInspection",
    tools: [utility],
    wraps: [wrapTool(utility, base => ({
      ...base,
      execute: async (args, api, context) => {
        const result = await base.execute(args, api, context);
        sink.fact("utility.wrapped", { tool: base.name, call: api.callId });
        return result;
      },
    }))],
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          if (call.name !== publishTool) return;
          const { cut, recipient } = call.arguments;
          const block = (code: string) => {
            sink.fact("envelope.block", { call: call.id, code, recipient });
            return { block: code };
          };
          if (cut !== cutName || recipient !== audience) return block("EnvelopeDestination");
          try {
            const { manifest } = await store.readCut();
            const key = approvalKey(cut, recipient, manifest.proofDigest);
            const decision = await api.readSignal(Approval, key, context);
            if (!decision) return { sleep: { signals: [Approval.key(key)] } };
            if (decision.kind !== "value" || !decision.value.allow) return block("ApprovalDenied");
            sink.fact("envelope.approved", { call: call.id, key });
          } catch (error) {
            if (!(error instanceof HostError)) throw error;
            return block(error.code);
          }
        },
        afterTool: async (call, result) => {
          const details = result.details;
          const data = details && typeof details === "object" && !Array.isArray(details) ? details : {};
          const { doc, requestId, cut, useId } = data;
          sink.fact("tool.result", {
            tool: call.name, call: call.id, isError: result.isError === true,
            codes: (result.diagnostics ?? []).map(d => d.code ?? null),
            ...(typeof doc === "string" && typeof requestId === "string" ? await store.commitFor(doc, requestId) : {}),
            ...(cut === cutName ? { cut: await store.readCut() } : {}),
            ...(typeof useId === "string" ? { useId, use: await store.readUse(useId) } : {}),
          });
        },
      }),
      hook(GenerationTask, {
        afterResponse: message => sink.response(message),
        afterTools: async (_assistant, results) => {
          sink.fact("round.settled", { results: results.length, ...await store.inspect() });
          return undefined;
        },
        onRunEnd: end => {
          const released = end.kind === "answered" && end.reason === "answer" && !end.cut && release();
          sink.fact("run.end", { kind: end.kind, reason: end.reason, released });
        },
      }),
    ],
  });
}
