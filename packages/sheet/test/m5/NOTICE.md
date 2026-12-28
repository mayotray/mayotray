# M5 fixture provenance and notices

These behavioral vectors include test inputs adapted from
[IntentionalitySoftware/chiselkit-sheet at d82a8a7](https://github.com/IntentionalitySoftware/chiselkit-sheet/tree/d82a8a791e327e404055edc72307a8a3f981c4e6),
including `tests/m5/{wasm,cycles,acyclic}`, `tests/m5/tiers.py` (registration,
refinement and admission), and `tests/m9/cancellation.py`. Native and Wasm
expectations use the pinned project's `crates/diff-harness/m5/referee` and
`tests/m5/wasm/oracle` respectively. The reference engine is the pinned, pristine
[IronCalc at 4a72046](https://github.com/ironcalc/IronCalc/tree/4a720464316d49ab6f00dd0365c59e8f79db8cf5)
as vendored in that checkout. This directory redistributes no upstream Rust
or Python implementation, binaries, locale tables, or time zone data.
See the pinned project's [full notices](https://github.com/IntentionalitySoftware/chiselkit-sheet/blob/d82a8a791e327e404055edc72307a8a3f981c4e6/NOTICE)
for the referee's own bundled dependencies.

## MIT License

Copyright (c) 2026 Intentionality Software

- Copyright 2023 EqualTo GmbH
- Copyright 2023 - Present IronCalc contributors
- Copyright 2026 - Present IronCalc GmbH

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
