# Where the tokens went

On November 30, 2026, `node bench/token-diet/analyze.ts` read 12 local session journals. They contain 242 recorded requests and **7,580,783 provider tokens**. Cache reads account for 7,119,488 (95.4% of input), uncached input for 345,234 (4.6%), and cache writes for zero. Output accounts for 116,061 tokens, including 51,733 reasoning tokens. Input cost totals 1,057,182.8 equivalents.

| Input category | Estimated tokens across requests | Share of attributed input |
| --- | ---: | ---: |
| tool/bash | 3,210,734 | 50.9% |
| assistant thinking | 847,403 | 13.4% |
| tool/read | 702,615 | 11.1% |
| assistant calls | 605,137 | 9.6% |
| tool declarations | 574,833 | 9.1% |
| system prompt | 134,969 | 2.1% |
| custom | 126,194 | 2.0% |
| assistant text | 73,664 | 1.2% |
| user | 17,423 | 0.3% |
| tool/edit | 7,865 | 0.1% |
| tool/task_output | 4,680 | 0.1% |
| tool/context_fold | 2,775 | 0.0% |
| tool/write | 1,211 | 0.0% |
| tool/update_goal | 287 | 0.0% |
| **Total** | **6,309,790** | **100%** |

Previously sent conversation content contributed an estimated **5,293,679** tokens (mean 21,875 per request, lower median 22,031, p90 43,491). This overlaps the category rows and excludes the system prompt and declarations. The calculation compares projected messages with the immediately preceding request in the journal, after applying branch selection, compactions, edits and active folds.

Requests per session averaged 20.2 (lower median 7, p90 56, maximum 77). Grouping by user messages gave 35 request-bearing segments (mean 6.9, median 1, p90 19, maximum 77). A continuation already underway at journal start counts as one segment. Historical journals have no externally graded task boundaries.

Provider usage gives the token and cost totals. Journals do not itemize input by message. Category estimates use the application's four-characters-per-token estimator on recorded content and collapsed system state. Seven requests lack recorded system/tool declarations. Provider framing, encrypted reasoning and adapter transformations can change actual input. No separate side-usage records appeared in this sample. Historical interactive title calls were not journaled, so their usage cannot be reconstructed. The benchmark uses print mode, which never starts automatic titling.

Offline adapter replay attributed 98,227 of the 847,403 visible thinking tokens to earlier user turns. [Per-switch simulations and reasoning replay](measures.md)
