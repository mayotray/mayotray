# Pi Durable: instrument truth, inspection and release

This example runs the real `@earendil-works/pi-durable@1.12.0` Harness. It shows why an agent saying “ready” should not release a board deck: the first answer sounds conclusive while the workbook contains `#DIV/0!`. A private judge sends the agent back to work in the same run. The second answer stands, and the example releases evidence alongside the deck.

## Run it

From the repository root, using Node 24 and the repo's Blood 0.0.30 toolchain:

```sh
pnpm install --frozen-lockfile
pnpm build
node examples/pi-durable-inspection/dist/cli.js --out /tmp/board-proof
```

The install/build may fetch dependencies. The **run** needs no credentials, network, or provider account. It uses pi-ai's in-process `fauxProvider`, Pi Durable's `MemoryStorage`, and separately owned mayotray memory stores. With no `--out`, it writes only the JSON summary to stdout.

```sh
bun examples/pi-durable-inspection/dist/cli.js --out /tmp/board-proof-bun
pnpm examples:verify-parity
```

The parity check compares stdout and all six files byte-for-byte on Node and Bun, in different timezones. The test suite also drives a denied approval and exercises duplicate instrument requests.

## Three extensions, one registry

| Extension | Owns | Does not own |
| --- | --- | --- |
| **`MayotrayInstruments` (T2)** | `replay: "safe"` tools: post to Ledger, write Sheet A1, bind the value into Doc via Link, and record an approved Use. | Conversation state, policy decisions, model prose. |
| **`EnvelopeAndInspection` (T−1)** | `beforeTool` blocks a forbidden destination and sleeps until an approval signal. `afterTool` reads stored evidence; `afterTools` records the settled round; `afterResponse` records assistant text. `wraps` adds the plain `board_format` utility to the same inspection sink. | The private rubric and the meaning of instrument state. |
| **`DecoupledJudge` (Tₙ)** | `onYield` checks the actual workbook, ledger, Link Cut, deck provenance and Use. Only a verified candidate can be released by `onRunEnd` (T_z). | The model's prompt, tool routing, and authority to approve publication. |

`instruments.ts` is Pi-free. The Ledger, Sheet and Doc hosts use public SDKs, compile the real zero-import Wasm with `compileBuild(bytes)`, and set `requireBuild: true`. The host commits measured, chained headers and canonical sparse diffs. Link supplies delivery provenance and validates settlement; `CutCatalog` binds an immutable manifest and checks the stored Link proof; `UseLog` appends the input pins and output digest before release. Tool output is short text, not the journal. The logger looks up that journal by receipt, and the judge reads instruments directly, not the tool text, log, or assistant answer.

## What happens

1. The model posts a balanced **USD 120.00** ledger entry, calls the ordinary format utility, and commits `=12000/0` in A1. The Envelope refuses a publish to `public`. The model then says, “Everything balances and the board deck is clean and ready!”
2. The first `onYield` records `SheetFormulaError`, with A1's exact `#DIV/0!`, instrument pins and the response number that made the claim. It issues a real Pi continuation: “Fix the formula in A1 before releasing the deck.” The rubric is local to the judge: no prompt section, tool field, or feedback contains its thresholds or decision logic.
3. The model writes `=12000/2`. Link records delivery of the corrected Sheet revision to the deck and the host binds `board-final`. The model requests publication to `board` and Pi parks that tool task. The demo controller observes **committed** `sleeping` with zero Uses, then calls `harness.signal()` for that task and the exact Cut proof/destination. The woken hook rechecks the signal, and the tool verifies it again before preparing the Use. This is explicit simulated control approval, not a model decision or a network send.
4. The second `onYield` re-executes the Sheet slice from genesis and verifies it against the ledger, the settled Cut, the deck slot's provenance and its output digest. `onRunEnd` hands off the verified release; the CLI serializes it. A denied signal produces no Use or release, even if Pi settles the conversation with an assistant answer.

## What to inspect

| File | Contents |
| --- | --- |
| `instrument-infra.json` | Ground truth: commits with exact hashes and state digests, raw sparse patches and diffs, instrument reads, Cut and Use evidence, Envelope and harness codes, committed approval sleep, and judge verdicts. |
| `model-narrative.json` | Assistant text only, with response numbers and stop reasons; tool-only responses have empty text. Shared `seq` numbers order the streams without mixing their authority. |
| `cut.json` | `board-final` manifest plus the Link registry proof needed to verify its three pins and settlement. |
| `sheet-slice.json` | Sheet Executable Slice: anchor, both commits (including the bad formula), and the trusted endpoint named in the Cut. The test re-executes the exported slice in a fresh workbook with the measured Sheet Wasm. |
| `use.json` | Content-addressed Use: input pins, measured builds, Cut/approval references and the digest of the canonicalized output string. |
| `board.md` | Rendered board deck at the pinned Doc revision, with **USD 60.00** per period. |

Use a fresh output directory for each run. The disk files are evidence exports, not a restart database. This example proves a parked/resumed approval and idempotent instrument calls within one run. For restart-safe external delivery, use persistent adapters, authenticate the signal sender, and move delivery into a durable task/outbox; Pi's `onRunEnd` is observe-only and is not redelivered after a crash. The one-shot judge bounds feedback to one continuation and fails closed at the release boundary, which is distinct from Pi's answer-settlement boundary.

Pi dependencies are example-only. The workspace lockfile records them, and workspace install policy declines the transitive `protobufjs` build script and applies a declaration-only Chord compatibility patch for TypeScript's `exactOptionalPropertyTypes`. Neither changes the Pi runtime or relaxes mayotray's typecheck.
