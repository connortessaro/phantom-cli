# Third-party notices

The PHANTOM CLI includes code ported from other projects. Each project's
license is below, with what was taken from it.

## Ramp CLI

Source: [ramp-public/ramp-cli](https://github.com/ramp-public/ramp-cli),
release v0.2.119 (`5fc4777`), the Router workspace in
`src/ramp_cli/router_ui/`. It is Python on Textual; the parts below were
rewritten in TypeScript for Ink.

| Ported part | From | Into |
| --- | --- | --- |
| The usage chart: stacked columns across the width, eighth-block caps, the scale and the axis labels | `chart.py` | `src/workspace/chart.mts` |
| Hiding the chart when too few rows are free | `widgets.py` (`MIN_CHART_ROWS`), `tabs/home.py` | `src/workspace/chart.mts`, `src/workspace/home.tsx` |
| Key hints with each key brighter than its word | `widgets.py` (`KeyHints`) | `src/workspace/parts.tsx` |
| The thin border of eighth blocks | `border.py` | `src/workspace/parts.tsx` |

```text
MIT License
Copyright © 2026 Ramp Business Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the “Software”), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```
