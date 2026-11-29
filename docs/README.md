# docs/

The user-facing documentation site for `@axium-lab/helix`. Static HTML, one
stylesheet, no build step and no dependencies — open `index.html` in a browser,
or serve the folder:

```bash
npx serve docs
```

| File | Covers |
|---|---|
| `index.html` | What it is, install, quick start, support matrix, the design in one page |
| `sdk.html` | The `Helix` class: responses, streaming, files, models, errors, warnings |
| `transports.html` | The nine transports, their config, URL resolution, the body-reading exceptions, writing your own |
| `dialects.html` | The four translation functions, the proxy recipe, provider asymmetries |
| `mapping.html` | Every field, three formats: the interactive OpenAI ⟷ IR ⟷ Gemini map |
| `reference.html` | The IR types, every export, and how to develop Helix itself |

The design system is [llm-mock](https://llm-mock.dev/api.html)'s, deliberately:
same palette, same layout, same components, so the two projects read as one.
`styles.css` is that stylesheet plus a short block at the end for the three
states llm-mock did not need — a `not implemented` badge, a warning callout and
a scroll container for wide tables.

The content is derived from [`README.md`](../README.md),
[`API.md`](../API.md) and [`CONCEPTS.md`](../CONCEPTS.md), which remain the
source of truth. **When the public surface changes, those change first.**

`mapping.html` is the one exception, and deliberately so: its field table is
derived from the dialects themselves — `src/core/request.ts`,
`src/core/response.ts`, `src/dialects/openai/{request,response}.chat.ts` and
`src/dialects/gemini/{request,response}.ts` — because no prose file records the
mapping field by field. Every row names its source file. **When a dialect gains
or loses a field, this page changes with it**, and the `tests/fixtures/README.md`
asymmetry list is the cross-check.
