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
| `transports.html` | The four transports, their config, URL resolution, writing your own |
| `dialects.html` | The four translation functions, the proxy recipe, provider asymmetries |
| `reference.html` | The IR types, every export, and how to develop Helix itself |

The design system is [llm-mock](https://llm-mock.dev/api.html)'s, deliberately:
same palette, same layout, same components, so the two projects read as one.
`styles.css` is that stylesheet plus a short block at the end for the three
states llm-mock did not need — a `not implemented` badge, a warning callout and
a scroll container for wide tables.

The content is derived from [`README.md`](../README.md),
[`API.md`](../API.md) and [`CONCEPTS.md`](../CONCEPTS.md), which remain the
source of truth. **When the public surface changes, those change first.**
