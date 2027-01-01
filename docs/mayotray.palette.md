# mayotray.palette

**Engine specification and implementation status**

mayotray.palette lets people and agents use color to organize work, ask questions about it, and see the same work from different perspectives.

The engine preserves the relationship between a color, the thing it describes, and the decision to use it. Applications can render that relationship differently while keeping its meaning and history intact.

The [SDK](../packages/palette) implements color inspection, versioned swatch resolution, authored actions, direct recall, temporary lenses, stepped scales, one-hop Link grouping and the renewal investigation. The [conformance tests](../packages/conformance/test/palette-recall.test.mjs) run the worked example against three workbook journals.

The remaining sections describe the broader design. An application supplies the highlight command, stable IDs, locators and authorized data. Persistent search indexes, shared lens storage, perceptual search, multi-hop traversal, inferred conventions and natural-language translation are outside this implementation.

## 1. The first question

> Show me everything I highlighted in yellow last week.

Someone spent Monday reviewing receivables, Wednesday preparing customer calls, and Friday reviewing renewals. They used yellow in three workbooks without creating a task, tagging a customer, or deciding what yellow meant.

They should be able to ask once, from any application, and get one navigable result. They should also be able to open those workbooks with the matching items emphasized, without changing anyone's formatting.

The person did one thing to make this possible. They highlighted something.

### The answer must survive change

| What happened later | What the answer should show |
|---|---|
| A row moved from 8 to 23 | Open row 23. Retain row 8 as the original location. |
| A colleague changed yellow to green | Include the original highlight. Show green as the current color. |
| The person cleared a highlight | Include it and mark it cleared. |
| A formula turned a different cell yellow | Exclude it from the person's manual actions. |
| A customer appears in two workbooks | Show both highlights. Offer grouping by customer. |
| A row was deleted | Show a historical reference only if retained and authorized. |
| A workbook became inaccessible | Omit its contents, links, counts, and identifying details. |
| A workbook started recording on Wednesday | State the gap for that accessible source. |

**Cross-workbook recall requires a searchable history of actions across participating sources.** Linking rows to the same customer is optional for recall. It becomes essential when the person asks what those highlights have in common or what happened next.

## 2. The questions Palette must keep separate

| Question | Evidence required |
|---|---|
| What did I highlight in yellow last week? | Authored actions and the color at each action |
| What is highlighted yellow now? | Effective, persistent highlights at the current revision |
| What looked yellow when I presented on Friday? | Saved presentation state, including its theme, lens, and inputs |
| Which yellow items still need a call? | Highlight evidence plus a defined follow-up rule and call records |
| What do I usually mean by yellow? | Observed patterns, explicit conventions, and counterexamples |

An application that imports only current formatting can answer the second question. It must identify unsupported historical questions. An old file modification date does not establish who highlighted a cell.

## 3. Ownership

| Component | Owns |
|---|---|
| Blood `color` | Color values, parsing, conversions, perceptual adjustments, luminance, contrast, and other available color math |
| mayotray.palette | Swatches, assignments, scales, color rules, highlight semantics, lenses, resolution, evaluation, and explanations |
| mayotray.brain | Plan commits and verify revision chains for the durable host |
| mayotray.link | Track declared dependencies between application endpoints |
| Application | Object identity, content, revisions, commands, rendering, and navigation |
| Host | Access decisions, persistence, action history, indexing, synchronization, retention, and query execution across sources |

Palette is a deterministic, headless engine. The same versioned inputs must produce the same decisions without network access, a model call, a clock, or a database. The host supplies time, data, permissions, and resolved relationships. The engine returns sparse state, mutation differences, presentation decisions, and diagnostics.

Use Blood's public [color package](https://raw.githubusercontent.com/anomalyco/blood/dev/pkg/color/README.md) for supported operations. Check the pinned Blood version before implementation. Reuse compatible [UI token roles](https://github.com/anomalyco/blood/blob/dev/pkg/ui/tokens/README.md) at application boundaries. Keep the core independent of a UI toolkit.

## 4. The color model

### Building blocks

| Concept | Contract |
|---|---|
| Swatch | Stable ID and version, value with color space and alpha, optional name, family, origin, and usage notes |
| Palette | Versioned collection of swatches, roles, scales, and constraints. References between collections must be acyclic. |
| Role | Named purpose such as `schedule.atRisk` or `brand.primary`. Its value can vary by theme. |
| Assignment | Persistent association between a stable subject and a swatch or role, scoped to a person, document, project, or organization |
| Scale | Rule mapping categories or values to colors, with explicit domain, missing-value policy, and out-of-range behavior |
| Theme | Interpretation of roles for an environment such as dark mode, projection, or print |
| Mark | Authored use of color on a target, such as a highlight, underline, fill, stroke, or annotation |
| Lens | Reusable view that selects targets and applies temporary visual encodings |
| Composition | Marks and surfaces seen together, including adjacent categories, backgrounds, and competing meanings |
| Constraint | Required or preferred property, with a scope, priority, and explanation |

An **assignment** can make Atlas blue wherever it appears. A **mark** can make one Atlas invoice yellow. A **lens** can temporarily emphasize every overdue invoice. All three can coexist.

### How applications use color

- **Identity** keeps a customer recognizable across a calendar, sheet, chart, and report.
- **Classification** distinguishes departments without implying order.
- **Measurement** uses sequential scales for volume, diverging scales around a target, and cyclical scales for repeating domains.
- **Attention** emphasizes exceptions while keeping surrounding information available.
- **Expression** coordinates brand, mood, hierarchy, and visual balance across creative work.
- **Annotation** lets people record a decision before they have words for it.

Preserve categorical assignments when the user sorts, filters, or adds data. Use stable keys for categories. A scale must declare whether different views share a domain or recalculate it locally. Two charts using different domains must expose that difference in their legends.

### Resolving a color

For each use, the application supplies a target, visual channel, purpose, background, theme, output medium, and neighboring marks. Palette returns the resolved color, source references, alternative cues, and any unmet constraints.

For a single channel, an explicit local override takes precedence over a scoped assignment, then a role default, then the application fallback. More specific assignments take precedence within the same scope hierarchy. Incomparable scopes require explicit priority. Report ties instead of relying on load order.

Apply the theme to role references. Preserve literal colors and pinned versions unless the author permits adaptation. A live reference follows its source. A pinned reference preserves the chosen revision.

Check the resulting composition. A pale yellow background may need dark text. An orange project identity beside an orange warning may need a separate warning symbol. Important information must remain available through labels, patterns, shapes, or equivalent cues. [W3C guidance on the use of color](https://www.w3.org/WAI/WCAG22/Understanding/use-of-color.html)

If required constraints conflict, report the conflict and offer alternatives. Never silently change a protected brand value or imply that a readability check passed when the background is unknown.

## 5. Capturing an action

An application must distinguish an intentional highlight from a decorative fill, a rule result, inherited styling, and a temporary overlay. It can give a fill command highlight semantics when that mapping is explicit and discoverable. Otherwise, keep the original command kind.

### Minimum action record

| Field | Meaning |
|---|---|
| `eventId`, `gestureId` | Idempotent event identity and the user action grouping its target changes |
| `sourceId`, `revision`, `sequence` | Owning source, committed revision, and source-local ordering |
| `actorId`, `origin`, `onBehalfOf` | Actual actor, command origin, and optional delegating person |
| `occurredAt`, `recordedAt` | Time of action and time received, both absolute instants |
| `operation`, `channel` | Apply, replace, clear, undo, or redo, plus the affected visual channel |
| `targets` | Stable target references and optional original locators at the action revision |
| `before`, `after` | Defined or absent mark, original swatch or role revision, resolved color, and family evidence |
| `causedBy` | Optional preceding event, copied source, rule, or agent run |

Record only the references and color evidence needed to explain the action. Content snapshots require separate authority and retention. A historical highlight presented with current cell text must label that text as current.

### Identity and history invariants

- A workbook and sheet ID plus stable row and column IDs can identify a cell. An address alone cannot.
- A range records membership at application time. A compressed representation must reproduce that membership after insertions, filtering, and sorting.
- A text highlight uses an anchored span with revision information. If the span becomes ambiguous, return an unresolved reference.
- A copy receives a new identity. It may retain lineage. A move preserves identity or supplies an explicit mapping.
- A formatting change and its action record commit together, or the source declares a capture gap. Retry delivery by event ID.
- Undo and redo refer to the original action. Preserve the history. Do not count redo as a new review decision.
- A lens, theme change, recalculation, or index rebuild never emits a manual highlight.
- A retained action has a known origin. Imported or incomplete evidence stays explicitly unknown.

The host can maintain an index by scope, actor, time, action kind, color family, and target. The action history is authoritative. Rebuilding the index must reproduce the same result at the same source revisions.

## 6. Query contract

### Default interpretation of the first question

```json
{
  "query": "actions",
  "scope": "connected-and-authorized",
  "actor": "self",
  "origin": ["manual"],
  "operation": ["apply", "replace"],
  "channel": "highlight",
  "color": { "match": "family", "value": "yellow", "at": "action" },
  "period": { "relative": "previous-calendar-week", "zone": "user" },
  "groupBy": "target",
  "include": ["evidence", "current-state", "location", "coverage"]
}
```

The host expands `self`, scope, calendar preferences, and dates before execution. Display the interpreted date range, time zone, and source scope. Use a half-open interval from the previous local week boundary to the current one. Default to Monday when no preference exists. Use local calendar arithmetic across clock changes.

Count a deliberate application of yellow, including a replacement with yellow. Exclude no-op writes, copied formatting, automatic rules, imports, and delegated actions by default. Offer a separate option for work done on the person's behalf. A later clear or undo changes current state and preserves the matching action.

### What counts as yellow?

| Match | Intended use |
|---|---|
| Exact swatch ID, optionally pinned to a version | “The review yellow from our brand kit” |
| Exact normalized value | “This precise color” |
| Family at action time | “Yellow last week” |
| Perceptual neighborhood | “Colors close to this sample” |
| Role or convention | “Everything marked for follow-up,” even if the role changed color |

Use an explicit family recorded for the chosen swatch first. Otherwise use the versioned family classifier active at capture. Record the method, version, and ambiguity. Keep uncertain matches separate and available for inspection. Never reclassify past actions silently after a palette edit. A swatch's display name alone is insufficient evidence.

For a perceptual search, record the comparison space, reference color, distance measure, threshold, and treatment of transparency. A request about visible appearance needs the relevant background and rendering context.

### Results and coverage

Each result exposes a stable reference, authorized display label, source, matching actions, time, original color, current state, and navigation action when available. Group by target by default. Preserve distinct actions on the same target. Offer grouping by gesture, source, person, or linked entity.

Report distinct gestures, target matches, and distinct targets separately. For large ranges, page through members without losing totals. A result cursor pins the query and source revisions. Recheck access on every page, navigation, and export.

Return coverage for accessible sources, including recorded intervals, synchronization watermarks, and unsupported history. Distinguish “no matches” from “history unavailable.” An offline source can contribute authorized cached evidence only under the host's access policy. Label its freshness.

## 7. Color lenses

A lens is a saved question paired with instructions for showing its answer. A person can move between lenses without rewriting underlying content or formatting.

### Lens definition

| Input | Examples |
|---|---|
| Scope | Current selection, workbook, project, or authorized connected sources |
| Selection | Authored highlights, current values, a predicate, a linked set, or a reviewed agent proposal |
| Time | Rolling previous week, fixed interval, current revision, or pinned evidence |
| Expansion | Related invoices through a named relationship, limited to one hop |
| Encoding | Role, scale, accent, outline, label, pattern, or de-emphasis |
| Context | Keep neighboring rows, isolate matches, or show related records separately |
| Composition | Channel priority, protected marks, conflict policy, and legend |
| Sharing | Private definition, shared live definition, or authorized snapshot |

### Example lens family

| Lens | Select | Show |
|---|---|---|
| Last week's review | My manual yellow highlights last week | Outline original targets and show their present state |
| Still waiting | Reviewed invoices with a defined follow-up overdue | Emphasize overdue items and distinguish unknown status |
| Customer context | Customers connected to those invoices | Mark direct matches with solid outlines and related items with dashed outlines |
| Exposure | Open balance for those customers | Apply one shared scale across workbooks |
| Changes since review | Fields changed after my last highlight per target | Show changed fields and their revision times |
| Presentation | Selected findings for a meeting | Retain meaning with a projection theme and direct labels |

### Behavior

1. Resolve the permitted scope and evaluate the selection against explicit revisions.
2. Expand only the relationships named by the lens.
3. Keep direct evidence, related records, inferred matches, and unknowns distinct.
4. Resolve encodings against the existing composition.
5. Return a sparse overlay, legend, explanation, and coverage report.
6. Remove the overlay when the lens closes.

Closing a lens reveals the latest underlying state, including concurrent edits. Never restore a stale copy of the original document. Activating a lens must leave document revisions, undo history, and other viewers' displays unchanged.

Lenses combine through union, intersection, and difference over stable target sets. Apply these operations before encoding. Combining customer and invoice sets requires an explicit relationship projection. Treat missing evidence as unknown where it could change membership.

Two lenses can use separate channels on one target. If both require the same channel, use explicit priority and disclose suppressed encodings in the legend. Preserve focus, selection, and critical application warnings. Provide a non-color result list even when the renderer cannot display an overlay.

A **live lens** reruns as its dependencies change. A **snapshot** pins its selection, inputs, and palette revisions for comparison. A **shared lens** runs with the viewer's access. The definition must distinguish “each viewer's highlights” from “the author's highlights.”

Saving a lens saves the definition. Applying it permanently is a separate, explicit command with a preview of affected objects, conflicts, and skipped targets. The host reports partial writes and supports undo for committed changes.

## 8. Working with mayotray.link

Link gives the engine a way to follow a highlighted object into other work. The proposed integration needs three operations.

| Request | Required result |
|---|---|
| Resolve a reference | Current authorized locator, historical locator if available, or an explicit unresolved state |
| Traverse a relationship | Typed, directed paths with provenance, time validity, and authorized endpoints |
| Track dependencies | Affected references when a link, assignment, or source revision changes |

For example, two highlighted invoices and a highlighted call-plan row may point to the same customer. Grouping produces one customer with three pieces of evidence. Expanding to that customer's other invoices adds context. It must never imply that the user highlighted those invoices.

Every traversal declares direction, allowed relationship types, maximum depth, and time basis. Bound fan-out, detect cycles, deduplicate by stable identity, and report truncation. Preserve the paths that explain inclusion. Do not merge records solely because their display names match.

“Which customer owned this invoice when I highlighted it?” requires historical relationships. “Who owns it now?” uses current relationships. Return unknown when historical evidence is unavailable.

Use live dependencies for current views and pinned dependencies for published work. Access restrictions apply to each traversed edge and object. A shared lens cannot reveal hidden records through a count, path, legend, or explanation.

## 9. Working with mayotray.brain

Brain verifies the revision chain. The durable host records the actor, recording time and Palette gesture in the same commit as the application edit. Palette reads those verified actions through the host. A History cut can supply commit pins to bound each journal. Current locations and historical locations require separate application evidence.

Palette can also own a Brain-backed document through `createRecordHost(store, paletteModel(palette))`.
That document versions the background, active swatches and saved lens definitions.
Each saved lens names a selection by document and stable ID. An optional commit pin freezes the declaration.
The application resolves the declaration against the requested input revision and supplies authorized targets at render time.
Changing a lens or its swatch leaves earlier authored gestures intact.

An optional agent translates questions and summarizes results. Structured queries run directly without an agent.

### From language to evidence

1. An agent proposes a typed query or lens from the request.
2. The host resolves identity, dates, scope, and permitted sources.
3. Palette validates the plan and identifies ambiguous terms.
4. The host retrieves evidence and requests declared paths from Link.
5. Palette evaluates the plan and returns matches with reasons.
6. The agent summarizes the results with references to the underlying evidence.

Show material assumptions as editable filters. Ask for clarification when two interpretations would materially change a consequential action. A read-only question can show separate interpretations side by side.

### From habits to conventions

Suppose a person asks, “What am I using yellow for?”

An agent can compare marked and unmarked items within an authorized scope, look for repeated relationships, and surface counterexamples. It might find that yellow often precedes customer calls in one workbook and denotes uncertain estimates in another.

Offer a scoped convention such as “Yellow in Receivables means review before calling.” Preserve its author, scope, effective date, and evidence. Keep inferred, accepted, and explicitly recorded meanings separate. Accepting a convention today must not silently relabel earlier decisions.

An agent may propose a rule, lens, palette, or link. The engine validates it. A person can preview, edit, accept, or discard it. A recurring inference alone cannot change source records, create a permanent relationship, or establish a business status.

### From creative intent to constraints

“Make this report feel like a field guide, keep our customer colors, and reserve emphasis for exceptions.”

An agent can propose a restrained collection of paper, ink, and accent colors. Palette preserves locked assignments, checks readability and competing roles, and returns alternatives. A saved result stores the actual decisions so future rendering does not depend on repeating the prompt.

## 10. Questions that exercise the design

| Question | What makes it possible |
|---|---|
| Which customers did I flag in two or more workbooks last week? | Group direct matches by linked customer and count distinct workbooks. |
| Which invoices did I highlight before anyone else flagged their customer? | Compare ordered actions across authorized actors and linked targets. Qualify incomplete history. |
| What was yellow when I reviewed it, is green now, and still has an unpaid balance? | Join action-time color, current mark, and current financial data. |
| Which customers did I flag three weeks in a row without a recorded follow-up? | Group by local week and check call history coverage before asserting absence. |
| How much outstanding revenue is connected to my highlights? | Traverse to invoices, deduplicate by invoice ID, and group totals by currency. |
| Which forecasts changed after I signed off, and who changed the assumptions? | Link reviewed targets to dependencies and compare revisions after an explicit sign-off event. |
| Where do two reviewers disagree about risk? | Compare accepted reviewer conventions on the same subjects. Keep different color preferences separate. |
| What disappeared from this week's review because someone deleted or moved it? | Compare two saved selections using stable identity, tombstones, and move history. |
| Show related work I never highlighted. | Subtract direct historical matches from the authorized linked set and qualify coverage. |
| If we change the brand accent, where will it compete with warnings? | Simulate dependent compositions and report conflicts before publishing. |
| Which parts of this deck would lose meaning in grayscale? | Evaluate adjacent marks, labels, and alternative cues under a print theme. |
| Show the same portfolio by owner, margin, and uncertainty without changing the source. | Switch among categorical, diverging, and confidence lenses over shared targets. |

### Worked investigation

> Of the customers I highlighted in yellow across spreadsheets last week, which still owe us money, have no recorded call since I flagged them, and appear in next month's renewal forecast? Show the balance at risk once per customer.

Use the latest qualifying highlight per customer as the cutoff and display that choice. Follow explicit customer relationships from the highlighted targets. Keep the original targets as evidence.

Intersect those customers with the next calendar month's renewals. Retrieve open invoices as of the query revision. Deduplicate invoices before summing by customer and currency. Repeated forecast lines and multiple paths to an invoice must not multiply its value.

Check call records after each cutoff. Separate confirmed calls, no recorded calls in covered history, and insufficient evidence. A missing call log cannot prove that a call never happened.

Return a customer list with balances, renewal dates, highlight evidence, and source links. Offer a lens that outlines the original highlights, identifies related invoices, and distinguishes incomplete records. The person can move from a total back to the individual decisions behind it.

## 11. Public capabilities

These names describe behavior. They do not prescribe a language binding.

| Operation | Input → output |
|---|---|
| `create` | Seeds, roles, constraints → versioned palette and alternatives |
| `assign` | Subject, scope, color reference → stable assignment and difference |
| `map` | Values, domain, scale → encodings and legend |
| `resolve` | Usage, theme, composition → visual decision and provenance |
| `evaluate` | Composition, constraints → conflicts, evidence, and alternatives |
| `record` | Committed application action → normalized mark events and state difference |
| `query` | Validated plan, authorized evidence → grouped matches and coverage |
| `project` | Lens, resolved data, view context → sparse overlay and legend |
| `explain` | Decision or match reference → trace to rules, actions, and relationships |

Every operation that changes persistent state must distinguish preview from commit. Unsupported capabilities must be explicit. A host can support current-state lenses before it supports historical recall.

## 12. Acceptance criteria

The [worked example](mayotray.palette.example.json) supplies illustrative inputs and expected results for the first question. It is a conformance example, not a storage format.

The example should produce an answer like this.

> I found four items you highlighted in yellow across three workbooks from December 21 through 27. One is still yellow, one is green, one was cleared, and one was deleted. Renewals history starts December 23, so earlier highlights there may be missing.

One gesture covered two cells. One cell was highlighted twice. The four gestures produced five target matches across four distinct targets. The review lens outlines the three surviving targets. Link can group all three under one customer without collapsing the evidence.

### Conformance cases

| Case | Required result |
|---|---|
| Three workbooks, one question | Return all matching actions in scope with independent gesture and target counts. |
| Same target highlighted twice | Show one target with two actions and both timestamps. |
| Range sorted and expanded | Return only original members at their current locations. |
| Changed, cleared, or deleted mark | Preserve permitted historical evidence and disclose the current state. |
| New palette version | Preserve action-time family and value. Resolve live roles against the new version. |
| Previous week across a clock change | Include the local start boundary and exclude the next local start boundary. |
| Retried delivery and reordered ingestion | Produce identical results after reconciliation. |
| Revoked access | Recheck saved lenses, cached results, links, and exports. Omit inaccessible evidence. |
| Missing history or unavailable Link | Keep direct matches and label unsupported conclusions. |
| Agent unavailable | Execute the structured query and lens without a model. |
| Lens opened during collaboration | Closing reveals concurrent edits. No lens writes appear in document history. |
| Competing colors | Explain the collision and retain a non-color cue. |
| Published snapshot | Palette edits leave the authorized pinned rendering reproducible while inputs are retained. |
| Multiple paths to one invoice | Count the invoice once and preserve distinct evidence paths. |

## 13. Design milestones

**First milestone — recall across spreadsheets.** Capture manual highlight actions, preserve stable targets, index across workbooks, and return navigable results with coverage. Ship a temporary review lens and a structured query. Demonstrate the fixture end to end without Brain.

**Second milestone — follow relationships.** Add Link resolution, customer grouping, bounded expansion, and historical versus current relationships. Demonstrate the worked investigation with explicit data sources.

**Third milestone — interpret and reuse.** Add agent query translation, evidence summaries, scoped conventions, and saved or shared lenses. Verify that every inferred result is distinguishable from a recorded fact.

**Fourth milestone — coordinate color across media.** Extend assignments, scales, themes, and composition checks to charts, documents, presentations, and other renderers. Demonstrate a live rebrand alongside a pinned publication.

### Questions for each application integration

- Which commands in each application express a deliberate highlight?
- Which target types support stable identity through sorting, copying, merging, and deletion?
- Which family boundaries and ambiguity rules match how people describe yellow?
- What history can each host retain, and who may inspect deleted targets?
- Which Link relationships support historical resolution?

The first milestone succeeds when someone can recover a week of scattered review decisions without having organized them in advance.
