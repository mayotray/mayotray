# Versioning

Every public `@mayotray/*` npm package uses the same lockstep version:

```text
<Blood toolchain version>-rev.<N>
```

Blood is currently `0.0.28`, so releases are `0.0.28-rev.1`, `0.0.28-rev.2`,
and so on. `rev.N` is dot-separated so `N` compares numerically (`rev.10` after
`rev.9`).

## Rules

- Bump every public package together, even if only one changed.
- When Blood's pin changes, `N` starts over at `1` (`0.0.29-rev.1`).
- Never publish a plain Blood version such as `0.0.28`. That would outrank
  every `-rev.N` pre-release.
- Record the Blood pin in each package's `blood` field and in the changelog.
- Internal `@mayotray/*` dependencies stay `workspace:^` in the repo. Packed
  tarballs rewrite that to `^<version>` (`^0.0.28-rev.1`), which matches later
  revs of the same Blood line. A range like `^0.0.28` does **not**.

`npm publish` tags pre-releases as `next` unless told otherwise. The release
script always passes `--tag latest`, so `npm install @mayotray/<pkg>` installs
the newest rev.

## Release

The pin is `toolchain.blood` in [`scripts/wasm-manifest.mjs`](../scripts/wasm-manifest.mjs),
checked against `version=` in [`scripts/install-blood.sh`](../scripts/install-blood.sh).

```sh
node scripts/npm-release.mjs bump          # next rev from the pin and current packages
node scripts/npm-release.mjs bump --dry-run
```

Then tag `v<version>` and run the provenance and npm publish workflows. Do not
hand-edit a subset of package versions.

## Changelog

[`CHANGELOG.md`](../CHANGELOG.md) has one heading per lockstep release. Each
entry names the Blood toolchain and lists **Packages with changes**: packages
whose source actually changed since the previous tag. Packages that only
received the lockstep bump are omitted from that list.
