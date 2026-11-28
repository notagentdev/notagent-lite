# Prompt-cache hit rate of context folding (simulated)

Scenarios A–G were measured on 2026-11-25 by `test/cache/chr.test.ts` (`npx vitest run test/cache`).
Scenario H was measured on 2026-11-26 by the same test with the file recovery declaration. The new
declaration increases the frame size, and status exchanges are slightly shorter without the window and
percentage. The recovery row includes the path returned by the tool.

## Method

- **What runs is real.** The real session runtime (`createSessionRuntime`, as in `test/core`) runs with the
  real `read` tool and the real `context_fold` tool. pi-ai's real Anthropic adapter (`anthropic-messages`,
  model `claude-sonnet-4-6`) sends real HTTP requests and parses real SSE. The provider is redirected the
  supported way: a `models.json` entry for the built-in `anthropic` provider with `baseUrl` and `apiKey`.
  pi-ai is not patched.
- **The endpoint is a simulation** (`test/cache/anthropic-simulator.ts`). It is a loopback server that
  answers from a scripted model and bills each request by Anthropic's published prompt-cache rules
  (<https://platform.claude.com/docs/en/build-with-claude/prompt-caching>, read 2026-11-25). Each rule is
  cited at the code that implements it:
  - prefix order tools → system → messages;
  - one cache entry per `cache_control` block, keyed by the hash of the whole prefix up to it;
  - a hit needs an identical prefix;
  - a lookback of 20 positions per breakpoint, with consecutive `tool_use` and consecutive `tool_result`
    blocks each counting as one position;
  - at most 4 breakpoints (more is a 400 error);
  - a minimum cacheable length of 1,024 tokens for Sonnet 4.6;
  - 5-minute and 1-hour TTLs, measured from the start of the request and refreshed when an entry is read or
    written, on a clock the test controls;
  - `total = cache_read + cache_creation + input`.
- **Where the documentation is open, the simulation reads it against caching:**
  - a prefix below the minimum is neither written nor read;
  - an entry's lifetime is extended only by a request that reads it or carries a breakpoint exactly on it;
  - model, `tool_choice` and `thinking` are part of every entry's key.
- **Token estimate.** A block counts `ceil(n / 4)` tokens, where n is the UTF-16 length of its content:
  - the text of a text block;
  - the joined text of a `tool_result`;
  - name plus compact JSON input of a `tool_use`;
  - the compact JSON of a tool declaration.

  This is the rule notagent-lite's own estimate uses. So a comparison with the fold tool's numbers checks which
  blocks are re-sent; it does not check a tokenizer.
- **The sessions.** The scripted model reads one file per step: about 2,200 tokens per tool result, 20 s of
  simulated time per request. It folds as each scenario says. Cost is in input-token equivalents at
  Anthropic's ratios: cache read 0.1, 5-minute write 1.25, uncached 1.0. Output tokens are not counted; a
  fold summary is about 150 output tokens.

**Limits.** This shows what notagent-lite's requests cost **if** Anthropic bills by its documented rules. It does
not show:

- the real tokenizer;
- cache eviction before the TTL;
- routing or concurrency effects (requests here are strictly sequential);
- other providers: OpenAI-style automatic caching and Bedrock are not simulated.

Only one model's minimum length (1,024 tokens) is exercised.

## Results

| Scenario | Requests | Cache read | Cache write | Uncached | Hit rate | Cost | Cost change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A, 34 reads, no folding | 35 | 1,262,929 | 75,766 | 0 | 94.3 % | 221,000 | – |
| B, 34 reads, explicit fold at the old reminder endpoint | 36 | 787,288 | 79,075 | 0 | 90.9 % | 177,573 | −19.7 % |
| A, 80 reads | 81 | 7,037,585 | 177,518 | 0 | 97.5 % | 925,656 | – |
| C, 80 reads, 3 consecutive explicit folds | 84 | 2,115,528 | 186,091 | 0 | 91.9 % | 444,167 | −52.0 % |
| A, 34 reads, 6-minute pause after read 22 | 36 | 1,263,061 | 124,999 | 0 | 91.0 % | 282,555 | – |
| D, same pause, fold on return | 38 | 767,623 | 127,394 | 0 | 85.8 % | 236,005 | −16.5 % |
| A, 48 reads | 49 | 2,524,945 | 106,734 | 0 | 95.9 % | 385,912 | – |
| E, 48 reads, fold, extend, unfold 5.7 min later | 53 | 1,136,460 | 162,598 | 0 | 87.5 % | 316,894 | −17.9 % |
| A, 40 reads | 41 | 1,750,705 | 89,038 | 0 | 95.2 % | 286,368 | – |
| E, 40 reads, fold, extend, unfold 1.3 min later | 45 | 974,028 | 100,060 | 0 | 90.7 % | 222,478 | −22.3 % |
| G1, 34 reads, summary-only fold at reminder | 36 | 764,378 | 76,784 | 0 | 90.9 % | 172,418 | −22.0 % |
| G2, 12 reads, 5 early summary-only attempts | 18 | 110,830 | 28,292 | 0 | 79.7 % | 46,448 | −6.1 % |
| G3, 34 reads, fold with next read | 35 | 762,341 | 76,784 | 0 | 90.8 % | 172,214 | −0.1 % |
| A, 12 reads | 13 | 155,713 | 27,102 | 0 | 85.2 % | 49,449 | – |
| F1, 5 small folds, refused (each attempt ends the turn) | 28 | 410,249 | 29,820 | 0 | 93.2 % | 78,300 | +58.3 % |
| F1, the same 5 small folds forced past the guard | 28 | 250,521 | 71,360 | 0 | 77.8 % | 114,252 | +131.1 % |
| F2, out-of-order and short fold refused, then fold to newest step (vs A, 34 reads) | 40 | 985,473 | 77,705 | 0 | 92.7 % | 195,679 | −11.5 % |
| F2, the same, then fold to the old guard minimum | 40 | 1,234,913 | 102,649 | 0 | 92.3 % | 251,803 | +13.9 % |
| F2, the short fold forced past the guard | 39 | 1,396,233 | 124,300 | 0 | 91.8 % | 294,998 | +33.5 % |
| H, 42 reads, fold, unfold after 16 reads | 45 | 1,131,717 | 182,842 | 0 | 86.1 % | 341,724 | – |
| H, same session, restore to file after 16 reads | 45 | 1,062,429 | 94,675 | 0 | 91.8 % | 224,587 | −34.3 % |

Cost changes are against the matching A row, except G3, which is compared with G1.
B, C and E retain the old reminder policy and explicitly stop one step short of the new default.

B around its fold (request 24 calls `context_fold`):

| Request | 23 | 24 (fold call) | 25 (after the fold) | 26 | 27 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Cache read | 49,880 | 52,092 | 1,747 | 4,328 | 6,540 |
| Cache write | 2,212 | 2,282 | 2,581 | 2,212 | 2,212 |
| Uncached | 0 | 0 | 0 | 0 | 0 |

## What the assertions establish

- **Tools and system prompt.** They are read from cache on every request after the first, in every scenario
  except D. In D, the request after the pause reads nothing: every entry has expired. The baseline A behaves
  the same way after the pause.
- **The request right after a legal fold.**
  - For a fold after an earlier one (C), the cache read reaches exactly up to the pinned summary of the
    previous fold. Only the replacement and the tail are written.
  - For the first fold, the read covers tools and system (1,747 tokens). Only the 19-token first user
    prompt in front of the fold is written again: its entry was written once, more than 5 minutes earlier.
- **Recovery.** From the next request on, each request again reads the whole previous request from cache.
  This is the baseline's steady state; in A it holds for every request. Only the request after each fold
  (and, in D, after the pause) misses.
- **File recovery.** H folds at the first reminder and recovers the fold after 16 more reads, when the
  pre-fold checkpoint has expired. The request after file recovery reads all 37,549 tokens of the prior
  prompt from cache and writes 75 tokens for the new tool exchange. The request after `unfold` reads
  1,867 tokens from cache and writes 88,242 tokens.
- **Totals.** B costs 19.7 % less than A, C costs 52.0 % less, and D costs 16.5 % less than A with the same
  pause. B pays back after 3 reads, including the request for the fold itself.
- **Default range.** G1 succeeds on its only fold call. The cache write drops from 2,581 tokens in B to
  290 in G1 after the fold. G1 sends the summary and the fold exchange after the first user prompt. The
  extra finished read in B is gone.
- **Early summary-only calls.** In G2 the initial call has no finished step to fold. Folding the first
  refusal exchange would not shrink the context, so the second call is refused as well. The next three
  calls pass. All five add a request each, and the simulated input cost is 6.1 % below A.
- **Batching.** G3 applies the fold and carries both paired tool exchanges in the next request. It completes
  in 35 requests, the same as A and one fewer than G1.
- **The hit rate falls while the cost falls.** Folding makes the cached part of each request smaller, so a
  lower hit rate here means a cheaper session. The hit rate alone is not a measure of folding's cost.
- **Tool messages match the bill.** The numbers the tool reports as re-sent without the cache match what is
  billed:

  | Case | Reported | Billed |
  | --- | ---: | ---: |
  | Extension | 338 | 357 |
  | Cold unfold | 51,654 | 51,673 |
  | Refused short fold, forced (F2) | 46,784 | 46,803 |
  | Refused small folds, forced (F1) | 6,711 … 8,116 | equal to the token |

  The only deviation is the 19-token first prompt whose entry had expired. The asserted tolerance is
  1 token per re-sent block plus 40 tokens.

## Findings and changes

1. **The unfold message overstated its cost when the unfold is recent.** Unfolding 1.3 minutes after the
   extension, the tool reported 22,898 tokens re-sent, but 6,831 were billed. The restored context is
   byte-identical to the one sent before the fold, and its cache entries were still alive.

   `src/fold/tool.ts` now says "up to about N tokens …, fewer if <fold> is only minutes old, because the
   provider may still hold the restored context from before it." After the TTL, the bill matches N
   (51,654 reported, 51,673 billed).
2. **A fold at the guard's minimum barely pays off.** The guard requires that the tail a fold leaves behind
   is no larger than what it saves. That tail is written at 1.25, and each later request saves 0.1 per
   removed token. So a fold at the minimum pays back only after about 12 later requests: in F2 it did not
   pay back within the 10 remaining reads. The same fold up to the newest finished step cost 22 % less.

   The tail limit remains the contract in D3. The default range, status and retry guidance now use the
   newest finished step as the endpoint.

3. **What the guard prevents.** Forcing the five F1 folds drove simulated input cost to 114,252 token
   equivalents, compared with 78,300 when refused and 49,449 without folding. In F2 the old minimum
   failed to pay back over the remaining reads. The newest-step fold paid back after 7 reads, including the
   requests spent on the two refusals.

   F1's original +61.3 % was the cost of five refused attempts in a 13-request baseline session. Each
   attempt added three requests: one for `status`, one for `fold`, and one for the text reply after the error.
   The same 15 additional requests now cost +58.3 % with the revised tool messages. The extra input cost
   averaged 5,770.2 token equivalents per attempt. The post-refusal request alone cost 1,270, 1,523, 1,780,
   2,041 and 2,307 token equivalents in order. The model's summary output is billed separately and is
   outside the simulation's input totals.

## What follows for the user

- A summary-only fold at the reminder covers the newest finished step and cuts the next request's cache
  write (G1). Sending it with the next tool call saves a request (G3).
- After a pause longer than 5 minutes, the cache is cold with or without folding, and a fold then still pays
  (D).
- Extending a fold rewrites everything after its start. An unfold rewrites the restored range and the rest of
  the context: up to the number the tool reports, and less within a few minutes of the fold.
- Restore to a file when you need to look up exact content with `read` or `grep` while preserving the prompt cache.
- Many small folds, or short folds that leave a large tail, cost more than not folding. The guard refuses
  them.

## MCP catalogue changes

`test/cache/mcp.test.ts` runs the real CLI in RPC mode against the same simulated Anthropic
Messages endpoint. Both runs enable code mode and send four prompts with the same three lookup
results. The baseline returns those results from script literals. The MCP run invokes fixture tools
from scripts and starts with one direct declaration. One indirect server connects after the first
request, then withdraws its original tool and publishes a replacement. The direct server changes
its catalogue and reconnects on the last tool call.

| Scenario | Requests | Cache read | Cache write | Hit rate |
| --- | ---: | ---: | ---: | ---: |
| Code mode without MCP | 7 | 23,863 | 4,041 | 85.5% |
| MCP through code mode, with a direct tool | 7 | 27,809 | 4,720 | 85.5% |

Within each run, the serialized tool declarations and system prompt were byte-identical across all
seven requests. After the first request, every cache read covered those fields in full. The MCP run
carried the configured server section, direct declaration, resource helpers, and longer script calls.
These counts are simulated input-token estimates.

## Prompt and tool updates

No model in the shipped catalog sets the compatibility flags for in-place system messages and tool
changes. The **After** rows apply to models with the corresponding flags enabled in `models.json`.
With the flags unset, the adapters collapse the prompt and tool state and the session costs what it
cost before.

`test/cache/prompt-transcript.test.ts` ran seven scenarios with the installed Anthropic adapter and
`supportsMidConvoSystemMessages` and `supportsMidConvoToolChanges` enabled. Each scenario warms the
cache with six turns before the change. Resume opens the same disk journal in a fresh runtime against the same
simulated cache. The MCP scenario disables a configured deferred peer through `/mcp`.

| Scenario | Version | Requests | Cache read | Cache write | Hit rate | Cost |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| P1 Extension activates a tool | Before | 8 | 100,258 | 68,143 | 59.5% | 95,205 |
| P1 Extension activates a tool | After | 8 | 129,121 | 39,316 | 76.7% | 62,057 |
| P1 Tool search loads a tool | Before | 9 | 130,408 | 73,748 | 63.9% | 105,226 |
| P1 Tool search loads a tool | After | 9 | 164,657 | 39,535 | 80.6% | 65,884 |
| P2 Extension edits a section | Before | 8 | 100,227 | 68,112 | 59.5% | 95,163 |
| P2 Extension edits a section | After | 8 | 129,082 | 39,277 | 76.7% | 62,004 |
| P2 /mcp removes the server section | Before | 8 | 101,421 | 68,486 | 59.7% | 95,750 |
| P2 /mcp removes the server section | After | 8 | 130,506 | 39,471 | 76.8% | 62,389 |
| P3 Resume with the same state | Before | 8 | 129,060 | 39,255 | 76.7% | 61,975 |
| P3 Resume with the same state | After | 8 | 129,060 | 39,255 | 76.7% | 61,975 |
| P3 Resume with an added tool | Before | 8 | 100,258 | 68,143 | 59.5% | 95,205 |
| P3 Resume with an added tool | After | 8 | 129,121 | 39,316 | 76.7% | 62,057 |
| P4 Fold across a patch, then patch again | Before | 10 | 111,141 | 74,917 | 59.7% | 104,760 |
| P4 Fold across a patch, then patch again | After | 10 | 140,808 | 45,312 | 75.7% | 70,721 |

Cost is rounded to the nearest input-token equivalent. All requests in this table had zero uncached
input tokens outside cache writes. Tests assert a cache read through every previously sent block
before each patch. Blocks that arrived in the assistant's preceding response had never been sent as
request input and become cacheable on the next request. P4 also checks the exact cache frontier
before the folded range and verifies that the system patch survives inside that range.

### CLI built-ins

`test/cache/cli-builtins.test.ts` runs six turns with Anthropic’s default compatibility settings and
the same base tool loadout in both configurations. The CLI configuration adds three goal tools.
The clean CLI branch uses the incremental request projection. A no-op context handler on the same branch produces an identical serialized request.
A malformed codemode call activates the repair handler, which preserves the call ID and validation
result. Navigating back to a clean branch removes the handler.

| Configuration | Requests | Cache read | Cache write | Uncached input | Hit rate | Cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Without built-ins | 6 | 25,890 | 8,334 | 0 | 75.6% | 13,007 |
| With CLI built-ins | 6 | 29,905 | 9,137 | 0 | 76.6% | 14,412 |

The three goal declarations add **803 simulated input tokens** to the initial frame. In the
six-turn scenario this adds 803 written and 4,015 read tokens. In both seven-request MCP
scenarios it adds 803 written and 4,818 read tokens.

The local faux-provider timing probe uses 20 prompts after priming each padded journal, with folding
disabled. Times are milliseconds per prompt, including request preparation and the faux provider.

| Prior exchanges | Without built-ins | With CLI built-ins | With CLI built-ins and a no-op context handler |
| ---: | ---: | ---: | ---: |
| 500 | 0.48 | 0.51 | 2.59 |
| 2,500 | 1.11 | 1.28 | 12.08 |

### Goal continuations

`test/cache/goal.test.ts` loads the CLI built-ins in RPC mode and runs a budgeted goal through
multiple continuations, a mid-run edit, and a budget stop. Every request after the first reads
all the tokens from the previous request. The journal keeps one tool declaration and appends the
changes in goal context at the transcript tail.

| Scenario | Requests | Cache read | Cache write | Uncached | Hit rate | Cost | Cost change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Goal continuations, objective edit, budget limit | 7 | 39,050 | 13,687 | 0 | 74.0% | 21,014 | – |

### Background shell tasks

`test/cache/background-tasks.test.ts` starts a shell task in RPC mode, lets the initial turn
settle, and releases the task so its completion starts a new turn. The session journals a single
tool declaration snapshot. Requests two and three read the entire previous request from cache.

| Scenario | Requests | Cache read | Cache write | Uncached | Hit rate | Cost | Cost change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Background shell task and idle completion | 3 | 7,843 | 4,101 | 0 | 65.7% | 5,911 | – |

### Provider behavior from the installed pi-ai adapter code

| API | Prompt sections | Tool declarations |
| --- | --- | --- |
| `anthropic-messages` | In place with `supportsMidConvoSystemMessages`, otherwise collapsed. | In-place additions, removals and redefinitions with both flags and at least one tool in the leading system message. Otherwise the current tools go in the request-level list. |
| `openai-completions` | In place with `supportsMidConvoSystemMessages`, otherwise collapsed. | `supportsMidConvoToolAdditions` additionally enables in-place additions. A removal or redefinition moves the current list into the request frame once, and later additions can extend the prefix again. |
| `openai-responses`, `openai-codex-responses`, `azure-openai-responses` | In place with `supportsMidConvoSystemMessages`, otherwise collapsed. | Both that flag and `supportsAdditionalTools` allow in-place tool definitions and textual removal notices. The tool-search path supports additions. The remaining cases send the current list at the request level. |
| `mistral-conversations` | In place with `supportsMidConvoSystemMessages`, otherwise collapsed. | Current tools go in the request-level list. |
| `google-generative-ai`, `google-vertex`, `bedrock-converse-stream` | Always collapsed. | Current tools go in the request-level list. |
| `pi-messages` | The adapter forwards the transcript as-is. | The gateway decides how to serialize the transcript downstream. |

These are serialization properties from `dist/api` and `dist/utils/transcript.js` in the installed
package. They describe whether the adapter keeps the input prefix, independent of provider cache
availability, model-specific support, expiry and eviction.
