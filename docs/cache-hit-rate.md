# Prompt-cache hit rate of context folding (simulated)

All scenarios were measured on 2026-12-25 by `test/cache/chr.test.ts` (`npx vitest run test/cache`), with the
list of folded results, the `read` action and automatic folding in place. I and J are new. The section
"List of folded results" compares the others with the version before.

## Method

- **What runs is real.** The real session runtime (`createSessionRuntime`, as in `test/core`) runs with the
  real `read` tool and the real `context_fold` tool. pi-ai's real Anthropic adapter (`anthropic-messages`,
  model `claude-sonnet-4-6`) sends real HTTP requests and parses real SSE. The provider is redirected the
  supported way: a `models.json` entry for the built-in `anthropic` provider with `baseUrl` and `apiKey`.
  pi-ai is not patched.
- **Experiments are off** unless a scenario names one. A default session also has `thenRun` and `packOutputs` on;
  K shows the effect of `packOutputs`.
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
| A, 34 reads, no folding | 35 | 1,265,241 | 75,834 | 0 | 94.3 % | 221,317 | – |
| B, 34 reads, explicit fold at the old reminder endpoint | 36 | 799,173 | 79,581 | 0 | 90.9 % | 179,394 | −18.9 % |
| A, 80 reads | 81 | 7,043,025 | 177,586 | 0 | 97.5 % | 926,285 | – |
| C, 80 reads, 3 consecutive explicit folds | 84 | 2,161,953 | 187,063 | 0 | 92.0 % | 450,024 | −51.4 % |
| A, 34 reads, 6-minute pause after read 22 | 36 | 1,265,373 | 125,135 | 0 | 91.0 % | 282,956 | – |
| D, same pause, fold on return | 38 | 780,091 | 128,156 | 0 | 85.9 % | 238,204 | −15.8 % |
| A, 48 reads | 49 | 2,528,209 | 106,802 | 0 | 95.9 % | 386,323 | – |
| E, 48 reads, fold, extend, unfold 5.7 min later | 53 | 1,157,417 | 163,621 | 0 | 87.6 % | 320,268 | −17.1 % |
| A, 40 reads | 41 | 1,753,425 | 89,106 | 0 | 95.2 % | 286,725 | – |
| E, 40 reads, fold, extend, unfold 1.3 min later | 45 | 990,379 | 100,854 | 0 | 90.8 % | 225,105 | −21.5 % |
| G1, 34 reads, summary-only fold at reminder | 36 | 776,353 | 77,299 | 0 | 90.9 % | 174,259 | −21.3 % |
| G2, 12 reads, 5 early summary-only attempts | 18 | 116,659 | 28,673 | 0 | 80.3 % | 47,507 | −4.2 % |
| G3, 34 reads, fold with next read | 35 | 773,801 | 77,299 | 0 | 90.9 % | 174,004 | −0.1 % |
| A, 12 reads | 13 | 156,529 | 27,170 | 0 | 85.2 % | 49,615 | – |
| F1, 5 small folds, refused (each attempt ends the turn) | 28 | 417,340 | 30,073 | 0 | 93.3 % | 79,325 | +59.9 % |
| F1, the same 5 small folds forced past the guard | 28 | 257,688 | 71,557 | 0 | 78.3 % | 115,215 | +132.2 % |
| F2, out-of-order and short fold refused, then fold to newest step (vs A, 34 reads) | 40 | 998,528 | 78,216 | 0 | 92.7 % | 197,623 | −10.7 % |
| F2, the same, then fold to the old guard minimum | 40 | 1,246,938 | 103,057 | 0 | 92.4 % | 253,515 | +14.5 % |
| F2, the short fold forced past the guard | 39 | 1,406,559 | 124,565 | 0 | 91.9 % | 296,362 | +33.9 % |
| H, 42 reads, fold, unfold after 16 reads | 45 | 1,142,321 | 183,237 | 0 | 86.2 % | 343,278 | – |
| H, same session, restore to file after 16 reads | 45 | 1,073,759 | 95,070 | 0 | 91.9 % | 226,213 | −34.1 % |
| I, 80 reads, every reminder ignored, automatic folding off | 81 | 7,118,995 | 178,659 | 0 | 97.6 % | 935,223 | +1.0 % |
| I, same session, automatic folding on | 81 | 4,062,772 | 190,396 | 0 | 95.5 % | 644,272 | −30.4 % |
| J, 42 reads, fold, one folded result looked up through the saved transcript | 46 | 1,116,192 | 97,277 | 0 | 92.0 % | 233,215 | – |
| J, same session, the result read by its listed id | 45 | 1,077,961 | 97,171 | 0 | 91.7 % | 229,260 | −1.7 % |
| K, 80 reads, large results packed (`packOutputs`), no fold | 81 | 1,380,765 | 242,195 | 0 | 85.1 % | 440,820 | −52.4 % |

Cost changes are against the matching A row. G3 is compared with G1, H and J with their first row.
B, C and E retain the old reminder policy and explicitly stop one step short of the new default.

B around its fold (request 24 calls `context_fold`):

| Request | 23 | 24 (fold call) | 25 (after the fold) | 26 | 27 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Cache read | 50,153 | 52,365 | 2,020 | 4,834 | 7,046 |
| Cache write | 2,212 | 2,282 | 2,814 | 2,212 | 2,212 |
| Uncached | 0 | 0 | 0 | 0 | 0 |

## What the assertions establish

- **Tools and system prompt.** They are read from cache on every request after the first, in every scenario
  except D. In D, the request after the pause reads nothing: every entry has expired. The baseline A behaves
  the same way after the pause.
- **The request right after a legal fold.**
  - For a fold after an earlier one (C), the cache read reaches exactly up to the pinned summary of the
    previous fold. Only the replacement and the tail are written.
  - For the first fold, the read covers tools and system (2,020 tokens). Only the 19-token first user
    prompt in front of the fold is written again: its entry was written once, more than 5 minutes earlier.
- **Recovery.** From the next request on, each request again reads the whole previous request from cache.
  This is the baseline's steady state; in A it holds for every request. Only the request after each fold
  (and, in D, after the pause) misses.
- **File recovery.** H folds at the first reminder and recovers the fold after 16 more reads, when the
  pre-fold checkpoint has expired. The request after file recovery reads all 37,944 tokens of the prior
  prompt from cache and writes 75 tokens for the new tool exchange. The request after `unfold` reads
  2,020 tokens from cache and writes 88,242 tokens.
- **Totals.** B costs 18.9 % less than A, C costs 51.4 % less, and D costs 15.8 % less than A with the same
  pause. B pays back after 3 reads, including the request for the fold itself.
- **Default range.** G1 succeeds on its only fold call. The cache write drops from 2,814 tokens in B to
  532 in G1 after the fold. G1 sends the summary and the fold exchange after the first user prompt. The
  extra finished read in B is gone.
- **Early summary-only calls.** In G2 the initial call has no finished step to fold. Folding the first
  refusal exchange would not shrink the context, so the second call is refused as well. The next three
  calls pass. All five add a request each, and the simulated input cost is 4.2 % below A.
- **Batching.** G3 applies the fold and carries both paired tool exchanges in the next request. It completes
  in 35 requests, the same as A and one fewer than G1.
- **The hit rate falls while the cost falls.** Folding makes the cached part of each request smaller, so a
  lower hit rate here means a cheaper session. The hit rate alone is not a measure of folding's cost.
- **Tool messages match the bill.** The numbers the tool reports as re-sent without the cache match what is
  billed:

  | Case | Reported | Billed |
  | --- | ---: | ---: |
  | Extension | 334 | 353 |
  | Cold unfold | 51,883 | 51,902 |
  | Refused short fold, forced (F2) | 46,780 | 46,799 |
  | Refused small folds, forced (F1) | 6,707 … 8,100 | equal to the token |

  The only deviation is the 19-token first prompt whose entry had expired. The asserted tolerance is
  1 token per re-sent block plus 40 tokens.

## List of folded results

Each fold carries one line per large result behind it (`docs/spec/context-folding.md`). The version before
this change ran the same scenarios on the same day:

| Scenario | Cost without the list | Cost with the list | Change |
| --- | ---: | ---: | ---: |
| B, one fold | 178,456 | 179,394 | +0.5 % |
| C, three folds | 445,943 | 450,024 | +0.9 % |
| G1, one summary-only fold | 173,301 | 174,259 | +0.6 % |

The difference includes 87 tokens for the longer tool declaration. In G1 the request after the fold writes
242 tokens more. The scripted model reads the same files either way, so these rows show the price of the
list and none of its use.

J shows the use. After a fold, the model needs one earlier result again. Through the saved transcript this
takes two calls (`restore_to_file`, then a search in the file). By its listed id it takes one, and the session
costs 1.7 % less. How often a real model needs a folded result again was not measured.

## Automatic folding

In I the model ignores every reminder for 80 reads. One automatic fold cuts the cost from 935,223 to 644,272
(−31.1 %) and the largest request from 178,659 to 103,311 tokens. It adds no request, and only the request
right after it misses the cache. A model that folds when reminded still pays less (C: 450,024).

The simulation measures cost. It does not show how well a model continues with its own notes in place of a
written summary.

## Packed results

In K the experiment `packOutputs` replaces 76 of the 80 results by their start and end. That takes 19 rewrites
of the cached prefix, hence the lower hit rate. The largest request has 33,775 tokens (177,586 without). The
context stays below the first reminder, so no fold happens, and the cost is close to C with three folds.

The factor between removed and re-sent tokens was chosen in this scenario:

| Removed tokens per re-sent token | 2 | 3 | 4 | 5 |
| --- | ---: | ---: | ---: | ---: |
| Cost change against the same session with folding on and every reminder ignored | −52.9 % | −39.1 % | −44.0 % | −39.7 % |

The cache breakpoint on the last packed result matters: without it, factor 2 saved 28.7 % in place of 52.9 %.
A session that ends less than six requests after a packing pays for a rewrite it never recovers.

## Findings and changes

1. **The unfold message overstated its cost when the unfold is recent.** Unfolding 1.3 minutes after the
   extension, the tool reported 23,127 tokens re-sent, but 6,831 were billed. The restored context is
   byte-identical to the one sent before the fold, and its cache entries were still alive.

   `src/fold/tool.ts` now says "up to about N tokens …, fewer if <fold> is only minutes old, because the
   provider may still hold the restored context from before it." After the TTL, the bill matches N
   (51,883 reported, 51,902 billed).
2. **A fold at the guard's minimum barely pays off.** The guard requires that the tail a fold leaves behind
   is no larger than what it saves. That tail is written at 1.25, and each later request saves 0.1 per
   removed token. So a fold at the minimum pays back only after about 12 later requests: in F2 it did not
   pay back within the 10 remaining reads. The same fold up to the newest finished step cost 22 % less.

   The tail limit remains the contract in D3. The default range, status and retry guidance now use the
   newest finished step as the endpoint.

3. **What the guard prevents.** Forcing the five F1 folds drove simulated input cost to 115,215 token
   equivalents, compared with 79,325 when refused and 49,615 without folding. In F2 the old minimum
   failed to pay back over the remaining reads. The newest-step fold paid back after 7 reads, including the
   requests spent on the two refusals.

   F1's original +61.3 % was the cost of five refused attempts in a 13-request baseline session. Each
   attempt added three requests: one for `status`, one for `fold`, and one for the text reply after the error.
   The same 15 additional requests now cost +59.9 % with the revised tool messages. The extra input cost
   averaged 5,942.0 token equivalents per attempt. The post-refusal request alone cost 1,297, 1,549, 1,806,
   2,067 and 2,333 token equivalents in order. The model's summary output is billed separately and is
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
