import { defineSignal } from "@earendil-works/pi-durable";
import { bool, obj } from "@earendil-works/pi-schema";

export const Approval = defineSignal({ name: "board.approval", version: 1, schema: obj({ allow: bool() }) });
export const publishTool = "prepare_board_publication";

export const approvalKey = (cut: string, recipient: string, proofDigest: string) =>
  `${cut}:${recipient}:${proofDigest}`;
