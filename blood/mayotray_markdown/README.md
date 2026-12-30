# mayotray.markdown

Pure `caps: []` Markdown engine for Blood `0.0.28`. The public `md` event stream
provides GFM block spans and resolved inline tokens. `yaml` reads bounded metadata;
`html` supplies text and attribute escaping. No host imports or storage calls.

```blood
let page = mayotray.markdown.parse("# Notes\n\n- [ ] review\n")?
let index = mayotray.markdown.extract(page.source)?
let next = mayotray.markdown.apply(mayotray.markdown.init(), 0, [
    .SetMarkdown { source: page.source.clone() }
    .ToggleTask { task_index: index.tasks[0].task_index }
])?
mayotray.markdown.validate(next.state)?
```

`parse`, `extract`, `render_html` and `render_markdown` accept source text.
`init`, `validate`, `apply`, `transition` and `fork` implement revisioned snapshots.
`Refusal` identifies malformed requests and conflicts; `Bound` reports exceeded
resource limits. The isolated `mayotray.markdown_wasm` wrapper uses `mayotray.abi`
v1. See the [SDK contract](../../packages/markdown/README.md) for wire shapes,
limits, the safe HTML policy, reproducible tests and the edit grammar.
