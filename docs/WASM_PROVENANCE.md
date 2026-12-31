# Wasm artifact identity and provenance

The mayotray artifact manifest references executables by URL and digest; it does not embed Wasm bytes.

| Claim | What to check |
| --- | --- |
| **Identity** | Download the raw `.wasm`. Its byte count must equal `size`, and SHA-256 over those exact bytes must equal `digest` (with the `sha256:` prefix). Check both before loading the module. |
| **Declared origin** | `source`, package metadata and `mayotray.toolchain` describe what was built and how. The generator reads an existing build; it does not prove those bytes came from the declared commit or toolchain. |
| **Reproduced origin** | Check out `source.commit`, install the declared toolchain, run `mayotray.toolchain.command` and compare the rebuilt file at `mayotray.artifactPath` with the original entry's size and digest. Compare with the original reference, not a manifest regenerated from suspect bytes. The two-directory check tests build-path independence for representative modules on one pinned toolchain and platform, not every build or environment. |
| **Signed origin** | Verify a signed SLSA v1.0 attestation for the exact artifact digest, against the expected repository, source ref/commit and trusted build workflow. A signature is evidence about the build's origin, not a substitute for checking downloaded bytes or independently reproducing them. |

## Build and generate

In a clean checkout of the desired commit, install the versions declared by the manifest and run:

```sh
pnpm install --frozen-lockfile
pnpm check:fast
blood pkg fetch && blood check && blood lint && blood test
pnpm build
pnpm wasm:manifest
```

The workspace pins Blood `0.0.28` (`#de7e0ab5`, store vintage `#b6a0044a`).
Public npm packages use that pin as `<Blood>-rev.<N>` in lockstep; see
[Versioning](VERSIONING.md). Each package.json records the pin in `blood`.
CI and release builds use [`scripts/install-blood.sh`](../scripts/install-blood.sh)
to verify the Linux x86_64 archive's SHA-256 before extraction. All 12 upstream
entries in [`package.lock`](../package.lock) use release commit
`c3b7430d145ebedb7248e0b92a86780d14c8c211`: `ansi`, `csv`, `decimal`, `graph`,
`html`, `md`, `pdf`, `rational`, `verify` (test-only), `xml`, `yaml`, and `zip`.
Run the workspace gate once. The Sheet builder runs only the generated dispatch
test for each tier before producing its native peer and Wasm.
Sheet and Table share a checkout-local `.blood/csv.cache` keyed by the isolated
sources, manifests, lockfile, builder, Blood and linker versions. Each copy is
checked for integrity and ABI. To bypass reuse, set `BLOOD_DB` to an isolated
store and serialize workspace builds so packages do not compete for that store:

```sh
BLOOD_DB="$(mktemp -d)/store" pnpm -r --workspace-concurrency=1 run build
```

The generated `dist/wasm-manifest.json` is gitignored. It describes public
`@mayotray/*` package artifacts in `packages/*/dist/wasm/`, ordered by ID, with sorted
keys and export names. Package-specific IDs intentionally keep SDK copies
(e.g. `@mayotray/cloudflare`'s copy of Sheet XLSX) distinct even when their
digests match. A missing catalog artifact fails generation by default. Use
`--allow-partial` only for local manifests that intentionally cover a subset.

An untagged commit emits `<baseVersion>-dev.g<sha7>`, where `baseVersion` is
the package version without `+build` metadata and `sha7` is the first seven
lowercase hex characters of `source.commit`. The `g` makes the identifier
valid SemVer even for an all-numeric SHA prefix with leading zeroes. Dev
builds do not share the release's `(id, version)` cache key. An exact `v<pkgVersion>` tag
on the checked-out commit or an explicit `--release` emits `<pkgVersion>`
unchanged.

The default URLs are planned assets at
`https://github.com/mayotray/mayotray/releases/download/v<version>/<id>-<version>.wasm`.
The `unpublished` metadata means generation has not published or checked any URL.
Use `--assets-dir <dir>` to stage the exact bytes under those release asset names,
with `LICENSE` and the applicable `NOTICE-*` files. Keep these notices alongside
the binaries when redistributing them.
Use `--base-url https://example.org/wasm/` when the assets will live under a
different HTTPS directory. `--commit <full-lowercase-sha>` sets the declared
revision and its dev suffix without verifying that the local bytes were built
from it. A different revision than `HEAD` does not inherit `HEAD`'s tag.
`--out <path>` changes the output file; `--stdout` emits JSON only and does not
write the default file. Both can be combined to print and write the same JSON.

```sh
pnpm --silent wasm:manifest --stdout --base-url https://example.org/wasm/
pnpm wasm:verify-repro --against-manifest dist/wasm-manifest.json
pnpm wasm:verify-repro --quick --against-manifest dist/wasm-manifest.json
pnpm wasm:verify-repro --all --against-manifest dist/wasm-manifest.json
```

The verifier invokes the release Wasm builders, which copy repository source
inputs into separate compiler workspaces. It varies the absolute build path
and uses separate Blood stores, then compares raw, unstripped bytes. The
[`--quick` check](../scripts/verify-reproducible-wasm.mjs) covers six artifacts:
Sheet `tier0_calc.wasm`, Ledger `ledger.wasm`, Diagram `diagram.wasm`, PDF
`mayotray_pdf.wasm`, SQL `mayotray_sql.wasm`, and Video `video.wasm`. The default
check adds three: Sheet `tier3_full.wasm`, Brain `mayotray_brain.wasm`, and
Table `csv.wasm` (without cache reuse).
`pnpm wasm:verify-repro --all` rebuilds every distinct public Wasm module; with
`--against-manifest` it also verifies every catalog entry, including SDK copies.
`--all` and `--quick` are mutually exclusive. With
`--against-manifest`, both rebuilds must also match the listed digest and size,
whether the manifest has dev or release versions. On mismatch the command
fails and retains the comparison files; a byte mismatch is reported with its
first differing offset and Wasm section. Without a manifest the verifier
compares the two fresh rebuilds only.
The `bloodCommit` value records the short store vintage printed by
`blood --version`; it is not the compiler build ID or release Git commit.

## Read an artifact entry

`wasm-manifest.json` contains an `artifacts` array and a `metadata` object.
Select an entry by `id` and `version`. Its `urls` point to the raw module;
`media_type` is `application/wasm`. Check `size` and `digest` before use.
Keep the `source` revision and `mayotray` package, path, import count, export
names and toolchain together with the digest. If you mirror the file, verify
that the new URL serves exactly the same bytes.

## Release publication and optional attestation

The **Build release provenance** Actions workflow is manual-only. A normal
dispatch builds and uploads the manifest, named Wasm assets, and notices to the
workflow run without publishing anything. For an approved release, dispatch on
its existing `v<pkgVersion>` tag. Set `publish_release` and enter that same tag
in `release_tag` to publish the staged manifest, Wasm files, license, and
notices to GitHub Releases. The workflow creates the release for the existing
tag or replaces assets with matching names on an existing release; it does not
create tags. Tag dispatches pass `--release` to emit exact package versions.
Enable `attest` if available; when requested, attestation must succeed before
publishing. This workflow does not publish npm packages or deployments.
Only the isolated signing job receives `id-token: write` and `attestations: write`.
Unsigned workflow artifacts are not signed provenance.

## Publish npm packages with a trusted publisher

Once per public package, open its settings on npmjs.com, select **GitHub Actions**
under **Trusted Publisher**, and enter:

| Field | Value |
| --- | --- |
| Organization or user | `mayotray` |
| Repository | `mayotray` |
| Workflow filename | `npm-publish.yml` |
| Environment name | Leave blank |

Leave the publisher stage-only unless direct publication is needed. Enable
`npm publish` under **Allowed actions** on each package before using direct
mode. The workflow does not use stored npm credentials.

An approved release tag must already exist and contain
`.github/workflows/npm-publish.yml`. Dispatch **Publish npm packages** on that
tag and enter the same value in `release_tag`. The workflow verifies the rebuilt
Wasm catalog against `wasm-manifest.json` on the corresponding GitHub Release
when that asset exists. Without the asset it warns and verifies the local
catalog only. Publish the GitHub Release assets first to get the independent
digest check.

Start with `dry_run: true` to pack and run `npm publish --dry-run` without OIDC or
any registry writes. The default `mode: stage` submits tarballs for maintainer
review and 2FA approval on npmjs.com. Approve them in dependency order, starting
with host, brain, and link and ending with cli. `mode: publish` publishes
directly. Both modes skip exact versions already live; review pending staged
versions before retrying a partially completed staging run. Prereleases use
the `next` dist-tag.
