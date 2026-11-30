# TD1 smoke checkpoint

**The fork used 15.1% more tokens.** Both builds passed both tasks. Cache-weighted input cost fell on each task and by 38.8% overall. The 60% token-reduction target remains unproven. All four runs used openai-codex/gpt-6.2-sol at the default medium thinking level.

| Task | Tokens main → fork | Input cost main → fork | Requests main → fork | Passes main → fork |
| --- | ---: | ---: | ---: | ---: |
| Booking boundary | 13,074 → 12,331 | 10,928.8 → 6,049.6 | 5 → 5 | 1/1 → 1/1 |
| Noisy importer | 16,423 → 21,632 | 9,667.4 → 6,550.0 | 6 → 6 | 1/1 → 1/1 |
| **Total** | **29,497 → 33,963** | **20,596.2 → 12,599.6** | **11 → 11** | **2/2 → 2/2** |

The fork read 22,656 cached tokens compared with 8,832 on main. Uncached input fell from 19,713 to 10,334. Output was 952 on main and 973 on the fork. Each task has one observation per build. The smoke cannot establish which switch caused the changes.

Across 12 historical sessions (242 requests), the largest estimated input categories were Bash output (50.9%), assistant thinking (13.4%), file reads (11.1%), assistant tool calls (9.6%) and tool declarations (9.1%). Previously sent conversation content averaged 21,875 estimated tokens per request. [Baseline](baseline.md) · [Measures](measures.md)

A full comparison with **three fresh replicas** of 12 tasks on two builds would require **72 runs**, roughly **1,080 requests and 29 million tokens**. This planning estimate uses the smoke mean for 60 short runs (5.5 requests, 15,865 tokens each), and the mean of the three historical sessions above 25 requests for 12 long runs (62.3 requests, 2.35 million tokens each). The two 28-module migrations have no live calibration yet. Their lengths dominate the uncertainty. The full comparison awaits approval.

## Verification

Commands ran from the experiment worktree. The build and type check passed, Biome checked 20 files cleanly, and all 66 targeted tests passed across seven files. The analyzer and paired report both exited successfully.

```sh
npm run build
npx tsc --noEmit
npx biome check bench/token-diet/*.ts test/token-diet test/cache/token-diet.test.ts test/cache/session.ts src/config/settings-validation.ts src/config/types.ts src/core/workspace.ts src/tools/output/index.ts src/tools/output/shell-preview.ts src/tools/shell/tool.ts src/tools/read.ts src/tools/types.ts biome.json tsconfig.json
TMPDIR="$PWD/.scratch" TMP="$PWD/.scratch" TEMP="$PWD/.scratch" npx vitest run --silent=false test/token-diet test/cache/token-diet.test.ts test/tools/read.test.ts test/tools/bash.test.ts test/tools/powershell.test.ts test/tools/output
git diff --check
node bench/token-diet/analyze.ts
node bench/token-diet/run.ts main ../token-diet-baseline/dist/cli.js boundary smoke docs/token-diet/smoke.jsonl
node bench/token-diet/run.ts fork dist/cli.js boundary smoke docs/token-diet/smoke.jsonl
node bench/token-diet/run.ts fork dist/cli.js noisy smoke docs/token-diet/smoke.jsonl
node bench/token-diet/run.ts main ../token-diet-baseline/dist/cli.js noisy smoke docs/token-diet/smoke.jsonl
node bench/token-diet/report.ts docs/token-diet/smoke.jsonl main fork
```

Changed files are the benchmark sources and README in `bench/token-diet/`, the reports and raw smoke counters in `docs/token-diet/`, the production and configuration files listed in the Biome command, and `test/token-diet/{bench,measures}.test.ts`. The remaining candidate measures are listed in the measures report.
