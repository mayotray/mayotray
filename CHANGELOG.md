# Changelog

All public `@mayotray/*` packages share one lockstep version: `<Blood version>-rev.<N>`.
See [Versioning](docs/VERSIONING.md).

Each release records the Blood toolchain it was built with. All packages are published
together; **Packages with changes** names those whose source actually changed since the
previous tag, not every package that received the bump.

## 0.0.28-rev.1 — 2026-12-31

Blood toolchain: **0.0.28**

First release under Blood-aligned versioning: lockstep `<Blood>-rev.<N>` replaces
independent `0.3.0` numbers. `npm install @mayotray/<pkg>` installs this rev via
the `latest` dist-tag. Do not use a range like `^0.0.28`; it does not match
`-rev.N` pre-releases. Use `^0.0.28-rev.1` or an exact pin.

### Packages with changes

- `@mayotray/allocations`
- `@mayotray/brain`
- `@mayotray/calendar`
- `@mayotray/cloudflare`
- `@mayotray/commitments`
- `@mayotray/config`
- `@mayotray/diagram`
- `@mayotray/doc`
- `@mayotray/emulate`
- `@mayotray/facts`
- `@mayotray/graph`
- `@mayotray/host`
- `@mayotray/inventory`
- `@mayotray/ledger`
- `@mayotray/link`
- `@mayotray/markdown`
- `@mayotray/pdf`
- `@mayotray/pipeline`
- `@mayotray/plan`
- `@mayotray/policy`
- `@mayotray/queue`
- `@mayotray/rates`
- `@mayotray/reconcile`
- `@mayotray/schedule`
- `@mayotray/search`
- `@mayotray/sheet`
- `@mayotray/slides`
- `@mayotray/sql`
- `@mayotray/table`
- `@mayotray/timesheets`
- `@mayotray/todos`
- `@mayotray/video`
- `@mayotray/workflow`
