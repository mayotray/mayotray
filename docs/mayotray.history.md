# mayotray.history

**Specification and implementation status**

The [SDK](../packages/history) implements alignment, revision scans, endpoint diffs, transitions, named cuts, inspection, replay and isolated forks.
The [tests](../packages/conformance/test/history-timetravel.test.ts) exercise unrelated workbooks and a mixed Sheet and Table workspace.
Storage defaults to memory. `createKvHistory` pairs a persistent catalog and tag archive on SQLite KV. Host's `createKvSliceArchive` separately preserves sealed logs and their Wasm builds. The [persistence guide](mayotray.persistence.md) covers retention. The application owns protected storage, reference remapping and fork publication.

Given any set of independently revisioned documents, recover what each contained at a chosen time. Preserve that selection under a name. Let people inspect it or continue working in independent copies.

A person can discover a relationship between two spreadsheets today and compare their states last September. Neither spreadsheet needs prior registration with History, a shared workspace, or a Link relationship.

## Boundaries

| Component | Responsibility |
|---|---|
| Application | Give objects durable identities and explain domain changes. |
| mayotray.brain | Validate the transaction sequence and recording times within one document. |
| Durable host | Record commits, authorize reads, recover state, store pins and preserve archives. |
| mayotray.history | Select and align revisions, explain coverage, compare states, name results and plan forks. |
| mayotray.link, optional | Describe reactive relationships and verify settlement when requested. |
| [mayotray.timetravel](mayotray.timetravel.md), optional | Control modeled time and supply the execution context. |
| [mayotray.palette](mayotray.palette.md), optional | Express selections, differences and uncertainty through lenses. |

A tool can run alone. An application can use Brain and the durable host without installing History. History accepts ordinary document references. Adding an application to a workspace is an ordinary metadata edit in the application that owns membership.

### State that can change independently

History reads the same Brain-backed host interface for every member. The host owns persistence.
Include each document needed to answer the question. History cannot infer missing relationships, policies or observations from a workbook.

| Question | Revision to preserve | Recompute on demand |
|---|---|---|
| Where did this value go? | Link endpoints, mapping identity, cursor and recorded outcome | Path through the graph at that revision |
| Why was this outlined? | Palette lens, swatch and selection reference | Overlay for the permitted targets |
| Which cells match? | Selection ID, editable name, declaration, parameters and evaluator version | Membership on each chosen Sheet revision |
| Was this workspace healthy? | Tray policy, applicable thresholds and external observations | Health under that policy at an explicit evaluation time |

Link and Palette expose models for the [shared record host](../packages/host/src/records.ts).
The registry can advance when delivery fails, even if neither endpoint changes.
The Palette document can advance when a label changes, even if nobody edits a workbook.
Authored highlight actions remain in their application commits.

The Selection and Tray rows describe integration contracts. The [scenario](mayotray.scenarios.md) uses a Table as the declaration owner.
Historical evaluation requires the evaluator version and any relevant schema, clock, permissions or other input documents.
Retain a report separately only when the exact output shown at the time matters.
Keep live outboxes, leases and dispatch bindings outside historical restoration.
A copied Link registry retains the original IDs. A host must remap endpoints and authorize delivery before enabling a copy.

### Reapplying a declaration

`history.reapply` resolves a declaration and evaluates it against an ordered list of target revisions.
The declaration and inputs can have different ages. A stable ID survives a rename.
The application supplies a trusted evaluator. History never executes rule text or saves returned members.
A successful result with zero matches differs from a missing revision.
When reproducing an earlier decision, use the original declaration pin and input pins.
When testing a revised rule, change only the declaration and keep the input revisions fixed.

### Existing building blocks

The [host](../packages/host/src/commit.ts) supports reads by transaction, commit pins, sealed slices, replay, continuations and durable forks. The timestamp changes add recording evidence and single-document time lookup. [CutCatalog](../packages/host/src/cuts.ts) binds names to sets of commit pins. A captured cut can stand alone. A settled cut requires a Link proof.

History uses the host's verified revision data. Recording lookups use binary search. Modeled queries scan retained revisions by run and segment. A deployment can add an index.
A tag stores an exact state slice per member and binds the pins only after verifying the copies. It does not preserve the entire prior journal. Keep action journals separately to replay past highlights after compaction.

## Time semantics

| Coordinate | Meaning |
|---|---|
| `tx` | Exact transaction within a document incarnation. Breaks recording-time ties. |
| `recordedAtMs` | Nondecreasing host recording time in Unix milliseconds. Equal values, including zero, are valid. |
| `observedAtMs` | Original host observation when a clock moved backward. Otherwise equal to recording time. |
| `ctx.clockMs` | The modeled instant supplied to an operation. Can repeat, jump, or rewind. |
| Effective date | When a business fact applies, if the application records it. |

Recording time is evidence from a particular host. It cannot establish which of two independent hosts acted first when their clocks disagree. Transaction numbers are local. Never sort across documents by transaction number alone.

An instant is inclusive. A range uses an inclusive start and exclusive end. Resolve “last week” with an explicit calendar, zone and reference instant. Show the resolved dates. Default “edits made in the last ten minutes” to recording time. Require a named run or clock domain for modeled-time comparisons.

### Resolving a document

For recording cutoff T, choose the greatest retained transaction with `recordedAtMs <= T` within the pinned head. An exact transaction selector can retrieve intermediate states that share a timestamp. Use the same rule in the native Brain history and durable host.
When compaction overtakes a probe, retry from the new floor without advancing the pinned head. If the floor overtakes the pinned head, report that the selection expired. An explicit live-head read can instead follow the new head when the sampled head expires.

| Result | Evidence |
|---|---|
| Found | An eligible revision with verified state and recording time |
| Not yet created | A dated genesis later than T |
| Time unavailable | Undated evidence prevents resolution |
| Below retention floor | The retained suffix starts too late. Try an authorized archive. |
| Source unavailable | An authorized source cannot be read or verified |

A missing source and a document that did not exist have different meanings. Never substitute today's state for a missing revision. A denied source contributes no names, counts, paths or data to discovery. Recheck authorization when resolving a saved result.

For modeled time, first restrict the search to the chosen run and recording cutoff. Within a forward-only segment choose the latest modeled instant at or before the target, then the greatest transaction at that instant. A rewind starts a new segment. If several segments qualify, return the choices. A missing modeled clock, including an unannotated fork, stays unknown. Never infer a payment's effective date from the clock alone.

## Operations

| Operation | Contract |
|---|---|
| `at` | Resolve a document by transaction, recording time or modeled selector. Return state, provenance and coverage. |
| `align` | Resolve independent documents against one selector. Capture each source's head and retention floor before searching. |
| `between` | Return changes in the interval with before and after references. Page against the same pinned heads. |
| `diff` | Compare endpoints by stable identity. Distinguish additions, removals, moves, value changes and unknowns. |
| `transitions` | Evaluate a predicate over successive states. Return every qualifying transition and its transaction. |
| `tag` | Bind a scoped name to a complete, recoverable set of commit pins. |
| `inspect` | Resolve the tag read-only. Keep the original document heads unchanged. |
| `fork` | Return editable transaction-zero snapshots with new identities and lineage. |
| `forkWorkspace` | Stage separate, journaled documents in a private MemoryStorage. Return the workspace after every fork succeeds. |
| `replay` | Restore recorded patches or rerun recorded operations with original inputs and verified builds. Identify the replay mode. |

For large histories, keep a rebuildable index ordered by document incarnation, recording time and transaction. Store links to authoritative evidence. Verify the chosen entry and boundary. An index must identify its newest covered revision. Scan the remaining journal or report the gap.

### Worked example

An analyst asks, “Whose payment state changed during week 36?” The spreadsheet stores only the latest payment amount.

1. Resolve the year, calendar, time zone and time dimension.
2. Recover the state immediately before the interval.
3. Follow each retained mutation through the interval.
4. Compare values by stable customer identity.
5. Report each change with the source revision.

If the amount changed from 20 to 40 and back to 20, the endpoint difference is empty. The transition query returns two changes. If the sheet contains no payment status or rule for deriving one, report amount changes only. A payment recorded during week 36 may have occurred earlier. If only weekly snapshots remain, disclose that intermediate changes are unknowable.

### Membership and tags

“Show the September states of today's workspace members” resolves membership now. “Show the workspace as it existed in September” resolves its membership document first at the September cutoff. Both calls then supply explicit members to `align`.

A tag may be created retroactively. Its creation time and requested cutoff are independent. Capture concrete pins once. Reopening the tag never reruns a relative query. The default catalog stores the assurance and exact pins. A host can store the selection, time basis, source heads, coverage and creator alongside the cut digest.

- **Captured** means each member is fixed independently. Concurrent cross-document writes can be partially visible.
- **Settled** additionally verifies the selected Link relationships against a pinned proof. It makes no claim about unrelated writes.
- **Atomic** requires a coordinator that guarantees a common snapshot. Refuse this assurance when that guarantee is unavailable.

A partial alignment is inspectable. A restorable tag requires all selected members, verified pins and protected recovery evidence. Use verified archives or retention leases before publishing the name. Fail explicitly if a build or required state cannot be preserved. Reusing a name for the identical manifest is idempotent. A conflicting manifest fails. A bare cut digest alone does not preserve data.

### Forks and replay

Default restoration creates new instances. Allocate a new ID for every selected member. Establish each destination at transaction zero with its own recording time. Preserve source pins separately. Remap internal references through the ID map using the owning adapters. Isolate external writes by default. A deliberately live external reference requires an explicit policy.

Stage a multi-document fork privately. Publish it only after every required member and relationship validates. A retry resumes the same plan. Report incomplete staging and clean up only resources owned by that plan. The original documents remain unchanged.

Replay uses original clock samples, seeds, builds and timezone data when available. Restoring a snapshot and recomputing a decision offer different evidence. Record the achieved level. Never repeat external side effects during inspection or replay.

## Acceptance scenarios and deployment requirements

- Two unrelated workbooks align retroactively. A third created later returns “not yet created.”
- Four commits at zero resolve to the fourth. An exact transaction still selects the second.
- A clock rollback retains both the observed time and the held recording time.
- An undated prefix, compacted prefix and empty result each produce distinct outcomes.
- A tagged revision survives compaction through verified recovery evidence. Without that protection, tag publication fails.
- A capture across an unsettled Link succeeds as captured. A settled request reports the blocking relationship.
- Sorting and filtering preserve customer identity. A reversed change appears in transitions and disappears from the endpoint diff.
- A fork with an internal link updates only its copied target. A failed fork leaves no visible partial collection.
- A lost permission prevents access to a previously saved tag's restricted contents.
- History operates without Link, TimeTravel, Palette or a model service.
