# mayotray.brain history

`verify(start, links, end)` checks at most 4,096 consecutive links per call.
For longer journals, pin each next page to the previous verified end revision.
The limit is on verification, not on JSON parsing by the enclosing guest.

`check_read(floor, at, head)` distinguishes `BelowFloor { floor }` from a
future `InvalidRequest` or an impossible `floor > head` (`CorruptHistory`).
Use it before fetching rows. The existing `window` still describes changes
*after* a transaction, not an inclusive history export.

For one document incarnation, pass `verify_retained` an independently trusted
checkpoint revision, the **inclusive** journal rows from that checkpoint
through a pinned end, and the end revision. This is one anchor plus at most
4,096 links. Genesis has no base; a compacted anchor keeps its journal base
with the preceding tx and same engine. The discarded prefix is not verified.

`History.at(tx)` returns the checked row, including optional host-provided
`receipt_id` and `actor` references. A missing reference (e.g. an expired
receipt at the floor) is distinct from a missing row. The host owns storage,
checkpoint authentication, payload digests and attribution. No new metadata
is required on a commit.

The standalone `mayotray.brain_wasm` guest uses
`mayotray.brain.dispatch` for all five operations. The SDK is
[`@mayotray/brain`](../../packages/brain). The v1 Sheet guest retains its
embedded `brain.checkRead {floor, at, head}` and
`brain.verifyRetained {anchor, entries, end}`. All tx values are canonical
decimal strings. Each inclusive entry has `base` (explicit `null` for genesis)
and `revision`, plus optional `receiptId` and `actor`. Both operations return
`{tx}` on success (the requested tx or verified end); `BelowFloor` includes
`details.floor`. These checks neither fetch nor modify any history.
