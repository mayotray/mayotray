import type { AssistantMessage } from "@earendil-works/pi-ai";

export function assistantText(message: AssistantMessage) {
  return message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
}

type Facts = {
  seq: number; event: string; [key: string]: unknown;
};
type Narrative = {
  seq: number; response: number; stopReason: AssistantMessage["stopReason"]; text: string;
};

export function createInspectionSink() {
  let seq = 0;
  let response = 0;
  const groundTruth: Facts[] = [];
  const narrative: Narrative[] = [];
  return {
    fact: (event: string, data: Record<string, unknown>) => {
      groundTruth.push(structuredClone({ ...data, seq: ++seq, event }));
    },
    response: (message: AssistantMessage) => {
      narrative.push({ seq: ++seq, response: ++response, stopReason: message.stopReason, text: assistantText(message) });
    },
    currentResponse: () => response,
    snapshot: () => structuredClone({ groundTruth, narrative }),
  };
}

export type InspectionSink = ReturnType<typeof createInspectionSink>;
