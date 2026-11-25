# Prompt-cache hit rate of context folding (simulated)

Measured on 2026-11-25 by `test/cache/chr.test.ts` (`npx vitest run test/cache`). The numbers below are
printed by that test.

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

  This is the rule better-pi's own estimate uses. So a comparison with the fold tool's numbers checks which
  blocks are re-sent; it does not check a tokenizer.
- **The sessions.** The scripted model reads one file per step: about 2,200 tokens per tool result, 20 s of
  simulated time per request. It folds as each scenario says. Cost is in input-token equivalents at
  Anthropic's ratios: cache read 0.1, 5-minute write 1.25, uncached 1.0. Output tokens are not counted; a
  fold summary is about 150 output tokens.

**Limits.** This shows what better-pi's requests cost **if** Anthropic bills by its documented rules. It does
not show:

- the real tokenizer;
- cache eviction before the TTL;
- routing or concurrency effects (requests here are strictly sequential);
- other providers: OpenAI-style automatic caching and Bedrock are not simulated.

Only one model's minimum length (1,024 tokens) is exercised.

## Results

| Scenario | Requests | Cache read | Cache write | Uncached | Hit rate | Cost | vs A |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A, 34 reads, no folding | 35 | 1,262,929 | 75,766 | 0 | 94.3 % | 221,000 | – |
| B, 34 reads, one fold at the reminder | 36 | 788,388 | 79,127 | 0 | 90.9 % | 177,748 | −19.6 % |
| A, 80 reads | 81 | 7,037,585 | 177,518 | 0 | 97.5 % | 925,656 | – |
| C, 80 reads, 3 consecutive folds | 84 | 2,118,524 | 186,191 | 0 | 91.9 % | 444,591 | −52.0 % |
| A, 34 reads, 6-minute pause after read 22 | 36 | 1,263,061 | 124,999 | 0 | 91.0 % | 282,555 | – |
| D, same pause, fold on return | 38 | 769,423 | 127,582 | 0 | 85.8 % | 236,420 | −16.3 % |
| A, 48 reads | 49 | 2,524,945 | 106,734 | 0 | 95.9 % | 385,912 | – |
| E, 48 reads, fold, extend, unfold 5.7 min later | 53 | 1,139,212 | 162,860 | 0 | 87.5 % | 317,496 | −17.7 % |
| A, 40 reads | 41 | 1,750,705 | 89,038 | 0 | 95.2 % | 286,368 | – |
| E, 40 reads, fold, extend, unfold 1.3 min later | 45 | 976,166 | 100,244 | 0 | 90.7 % | 222,922 | −22.2 % |
| A, 12 reads | 13 | 155,713 | 27,102 | 0 | 85.2 % | 49,449 | – |
| F1, 5 small folds, refused (each attempt ends the turn) | 28 | 418,041 | 30,364 | 0 | 93.2 % | 79,759 | +61.3 % |
| F1, the same 5 small folds forced past the guard | 28 | 256,516 | 73,395 | 0 | 77.8 % | 117,395 | +137.4 % |
| F2, out-of-order and short fold refused, then fold to the newest step (vs A, 34 reads) | 40 | 987,229 | 77,887 | 0 | 92.7 % | 196,082 | −11.3 % |
| F2, the same, then fold to the guard's minimum | 40 | 1,237,449 | 102,909 | 0 | 92.3 % | 252,381 | +14.2 % |
| F2, the short fold forced past the guard | 39 | 1,398,709 | 124,572 | 0 | 91.8 % | 295,586 | +33.7 % |

B around its fold (request 24 calls `context_fold`):

| Request | 23 | 24 (fold call) | 25 (after the fold) | 26 | 27 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Cache read | 49,908 | 52,120 | 1,775 | 4,368 | 6,580 |
| Cache write | 2,212 | 2,294 | 2,593 | 2,212 | 2,212 |
| Uncached | 0 | 0 | 0 | 0 | 0 |

## What the assertions establish

- **Tools and system prompt.** They are read from cache on every request after the first, in every scenario
  except D. In D, the request after the pause reads nothing: every entry has expired. The baseline A behaves
  the same way after the pause.
- **The request right after a legal fold.**
  - For a fold after an earlier one (C), the cache read reaches exactly up to the pinned summary of the
    previous fold. Only the replacement and the tail are written.
  - For the first fold, the read covers tools and system (1,775 tokens). Only the 19-token first user
    prompt in front of the fold is written again: its entry was written once, more than 5 minutes earlier.
- **Recovery.** From the next request on, each request again reads the whole previous request from cache.
  This is the baseline's steady state; in A it holds for every request. Only the request after each fold
  (and, in D, after the pause) misses.
- **Totals.** B costs 19.6 % less than A, C costs 52.0 % less, and D costs 16.3 % less than A with the same
  pause. A fold up to the newest finished step (B) is paid back after 3 reads, counting the fold call's own
  request.
- **The hit rate falls while the cost falls.** Folding makes the cached part of each request smaller, so a
  lower hit rate here means a cheaper session. The hit rate alone is not a measure of folding's cost.
- **Tool messages match the bill.** The numbers the tool reports as re-sent without the cache match what is
  billed:

  | Case | Reported | Billed |
  | --- | ---: | ---: |
  | Extension | 404 | 423 |
  | Cold unfold | 51,732 | 51,751 |
  | Refused short fold, forced (F2) | 46,862 | 46,881 |
  | Refused small folds, forced (F1) | 6,777 … 11,151 | equal to the token |

  The only deviation is the 19-token first prompt whose entry had expired. The asserted tolerance is
  1 token per re-sent block plus 40 tokens.

## Findings and changes

1. **The unfold message overstated its cost when the unfold is recent.** Unfolding 1.3 minutes after the
   extension, the tool reported 22,976 tokens re-sent, but 6,831 were billed. The restored context is
   byte-identical to the one sent before the fold, and its cache entries were still alive.

   `src/fold/tool.ts` now says "up to about N tokens …, fewer if <fold> is only minutes old, because the
   provider may still hold the restored context from before it." After the TTL, the bill matches N
   (51,732 reported, 51,751 billed).
2. **A fold at the guard's minimum barely pays off.** The guard requires that the tail a fold leaves behind
   is no larger than what it saves. That tail is written at 1.25, and each later request saves 0.1 per
   removed token. So a fold at the minimum pays back only after about 12 later requests: in F2 it did not
   pay back within the 10 remaining reads. The same fold up to the newest finished step cost 22 % less.

   The tail limit itself is the fixed contract D3 and was not changed. The guidance was changed: the guard's
   refusal (`src/fold/plan.ts`) and the `status` line (`src/fold/status.ts`) now name the newest finished
   step as the better end, with the payback figures above.
3. **What the guard prevents.** Five small folds forced past the guard cost 47 % more than the same session
   with the folds refused. The F2 short fold forced past the guard cost 51 % more than folding to the newest
   step.

   The refused attempts are not free either: each costs extra requests over the whole context (F1, +61 %
   against A). The guidance already says folds should be few and large.

## What follows for the user

- A fold as the reminder suggests (from the oldest unfolded step to the newest finished one) pays for itself
  within about three requests. Over a long session it halves the input cost (C).
- After a pause longer than 5 minutes, the cache is cold with or without folding, and a fold then still pays
  (D).
- Extending a fold rewrites everything after its start. An unfold rewrites the restored range and the rest of
  the context: up to the number the tool reports, and less within a few minutes of the fold.
- Many small folds, or short folds that leave a large tail, cost more than not folding. The guard refuses
  them.
- One observation, unchanged because the specification fixes it: the reminder names the step before the
  newest finished step as the end. So a fold that follows the reminder literally re-sends one finished step
  (about 2,200 tokens here; request 25 in the table above).
