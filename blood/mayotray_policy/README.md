# mayotray.policy

`init()` starts an empty, default-deny policy. Use `apply(state, base_tx, edits)`
to bind a vocabulary and upsert rules in one atomic revision. `transition`
restores a validated snapshot at a new transaction; `fork` starts a detached
copy at transaction zero. Snapshots order declarations and rules by name or ID.

`trace` checks the supplied request against the entire pinned vocabulary before
testing any rule. `when` is a conjunction. Only exact i64 values are ordered.
Priority affects proof order, not effect precedence: a forbid wins over every
approval and permit. The engine decides whether an approval is needed, not
whether somebody granted it. Secret handles identify a key and scope, never a
credential. A blank resource matcher covers ordinary resources only.

`inspect` counts rules and vocabulary entries. `audit` accepts drafts and
reports binding errors, impossible conjunctions and unconditional shadowing.
`preview` returns a sparse diff and post-edit findings, even for ill-typed
drafts. Only valid candidates are replayed. `impact` returns decision changes
by zero-based index into the caller-supplied request batch.

The [SDK walkthrough](../../packages/policy/README.md) demonstrates the
JSON wire types and host responsibilities. The pure core owns no credentials,
storage, approval workflow, Link cursors, or trusted request history.
