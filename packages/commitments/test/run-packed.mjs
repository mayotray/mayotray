import { loadCommitmentsWasm } from "@mayotray/commitments/node";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { purchase } from "./purchase.ts";

process.stdout.write(JSON.stringify(await purchase(loadCommitmentsWasm(), loadLedgerWasm())));
