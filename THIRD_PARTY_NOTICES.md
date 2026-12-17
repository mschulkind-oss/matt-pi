# Third-Party Notices

Original code in this repository — the product extensions, tooling, tests, profiler, and
repository automation — is dual-licensed under **Apache-2.0 OR MIT** (see `LICENSE` and
`LICENSE-MIT`).

The source trees under `forks/` are patched forks of upstream projects. They keep their
upstream licenses and copyright notices. Nothing in this repository relicenses those upstream
trees.

## Fork roots

| Tree | Upstream | License | Notice |
| :--- | :--- | :--- | :--- |
| `forks/pi` | `earendil-works/pi` | MIT | `forks/pi/LICENSE` |
| `forks/pi-subagents` | `nicobailon/pi-subagents` | MIT | `forks/pi-subagents/LICENSE` |
| `forks/pi-background-tasks` | `Jawfish/pi-background-tasks` | MIT | `forks/pi-background-tasks/LICENSE` |
| `forks/pi-manage-todo-list` | `tintinweb/pi-manage-todo-list` | MIT | `forks/pi-manage-todo-list/LICENSE` |
| `forks/pi-automode` | `czottmann/pi-automode` | MIT | `forks/pi-automode/LICENSE.md` |
| `forks/pi-session-search` | `samfoy/pi-session-search` | MIT | `forks/pi-session-search/LICENSE` |
| `forks/pi-extensions` | `yofriadi/pi-extensions` | MIT | `forks/pi-extensions/LICENSE` |

## Nested notices retained in fork trees

- `forks/pi/apps/p2/plugins/terminals/vendor/ghostty/LICENSE` and
  `forks/pi/apps/p4/plugins/terminals/vendor/ghostty/LICENSE` — Ghostty, MIT,
  Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors.
- `forks/pi/apps/p2/third-party/pi.LICENSE` — Pi/support code, MIT,
  Copyright (c) 2026 Earendil Inc.
- `forks/pi/packages/mcp/THIRD_PARTY_NOTICES/modelcontextprotocol-typescript-sdk.txt` —
  Model Context Protocol TypeScript SDK, MIT, Copyright (c) 2024 Anthropic, PBC.
- `forks/pi/packages/schema/THIRD_PARTY_NOTICES/typebox-LICENSE` — TypeBox, MIT,
  Copyright (c) 2017-2026 Haydn Paterson.
- `forks/pi/packages/schema/test/fixtures/json-schema-test-suite/LICENSE` — JSON Schema
  Test Suite subset, MIT, Copyright (c) 2012 Julian Berman (pinned upstream commit is
  recorded in `forks/pi/packages/schema/test/fixtures/json-schema-test-suite/README.md`).
- `forks/pi/packages/schema/test/fixtures/meta-schemas/README.md` — official JSON Schema
  meta-schemas, AFL-3.0 or BSD-3-Clause (sources listed in that README; no separate license
  file ships with the unmodified JSON files).
- `forks/pi/packages/ai/test/data/json-test-suite.json` — JSONTestSuite parsing fixtures,
  MIT, Copyright (c) 2016 Nicolas Seriot; the source URL and license are embedded in the
  JSON file itself.
- `forks/pi/packages/tui/test/stdin-buffer.test.ts` — StdinBuffer tests based on OpenTUI,
  MIT, Copyright (c) 2025 opentui (header notice retained in the test file).
- Inline upstream attribution headers retained in `forks/pi` source files include
  `packages/coding-agent/src/utils/ansi.ts` (Sindre Sorhus, MIT),
  `packages/coding-agent/src/core/export-html/vendor/marked.min.js` (MarkedJS and
  Christopher Jeffrey, MIT), `marked-cjk-friendly.min.js` (Tatsunori Uchino and
  contributors, MIT), `apps/p2/plugins/workspace/fuzzy.ts` (Microsoft Corporation, MIT),
  `apps/p2/voice-server/supertonic_helper.py` (Supertone Inc., MIT), and
  `apps/p4/plugins/terminals/color-space.ts` (Björn Ottosson, MIT).
- `forks/pi-extensions/packages/*/LICENSE` — per-package MIT notices for the packages in
  that monorepo, including `pi-colgrep`, `pi-condense`, `pi-event-sounds`,
  `pi-hashline-edit`, `pi-mlflow`, `pi-permission-system`, `pi-session-recap`,
  `pi-subagent-herdr`, `pi-thinking-preview`, and `pi-tilth`.
- `forks/pi-extensions/packages/pi-colgrep/THIRD_PARTY_LICENSES/next-plaid-LICENSE.Apache-2.0.txt` —
  next-plaid, Apache-2.0; `skills/colgrep/SKILL.md` also carries the LightOn attribution.
- `forks/pi-extensions/packages/pi-tilth/THIRD_PARTY_LICENSES/tilth-LICENSE.MIT.txt` —
  tilth, MIT, Copyright (c) 2026 Jahala.
- `forks/pi-automode/docs/permission-ui-license.md` — permission UI code, MIT,
  Copyright (c) 2026 MasuRii and Christopher D. Lasher.

## Historical ported footer attribution

[`extensions/footer.ts`](./extensions/footer.ts) was replaced by an original, purpose-built status bar implementation with
zero `pi-archimedes` source remaining. Earlier releases of [`extensions/footer.ts`](./extensions/footer.ts) were ported from
the MIT-licensed `danielcherubini/pi-archimedes` project (the upstream `pi-archimedes` fork tree
itself is no longer distributed in this repository), and its attribution is retained below for those
historical releases:

```text
MIT License

Copyright (c) 2026 Daniel Cherubini and contributors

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
```
