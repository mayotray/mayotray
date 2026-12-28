# Contributing to mayotray

Open an issue for a bug report or proposal. For bugs, include a minimal
reproduction, the affected version or commit, and the expected and actual
results. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

Use the Node, pnpm, Blood, and linker versions in the
[build instructions](docs/WASM_PROVENANCE.md). From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm check:fast
pnpm build
pnpm typecheck
pnpm test
```

For Blood changes, also run `blood pkg fetch && blood test && blood check &&
blood lint`. Keep changes focused, add a regression test for fixes, and include
what you verified in the pull request.

Contributions are licensed under the repository's [MIT License](LICENSE).
