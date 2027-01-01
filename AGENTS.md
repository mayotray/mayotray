# mayotray

- Use lowercase `mayotray`, `mayotray.dev`, `mayotray.*` for Blood packages, and `@mayotray/*` for npm packages.
- Read the `blood` skill before editing Blood source or manifests. Keep Blood pinned to `0.0.29` and check upstream `pkg/*` for existing utilities before writing new ones.
- Run `blood test && blood check && blood lint` for every Blood change. For each runtime engine, also build a zero-import `wasm32-unknown-unknown` cdylib with `--release --opt z` and verify it with host-side execution tests.
- Never use unaudited Blood crypto or TLS in production paths, including `std.crypto`, BLAKE3 in `std.hash`, `pkg/tls`, and `pkg/jwt`.
- Keep Wasm cores storage-agnostic: emit canonical sparse snapshots and `MutationDiff`s; keep SQL and SQLite in the host.
- Depend only on public package APIs. Do not import private code across package boundaries; each package must be able to split out of the monorepo.
