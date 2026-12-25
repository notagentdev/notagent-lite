# Context folding

Source citations beginning with `core/` or `modes/` are relative to notagent's `crates/notagent/src/`. Other notagent paths are relative to its repository root. Pi citations are relative to the root of the [pi repository](https://github.com/earendil-works/pi) at commit `c11a73b`.

## Model interface

Offer one tool, `context_fold`, labeled `context fold`. Notagent registers it when the main session supplies a handler and folding is enabled, subject to the active tool set. The global setting is `contextFolding`, enabled by default. Switching it updates tool availability, reminders and projection of existing folds, with an immediate rebuild when idle and a pre-request rebuild when streaming. The normal compaction checkpoint still applies. [`core/tools/context_fold.rs:138–167,203–225`; `core/tools.rs:239–250`; `core/agent_session.rs:1882–1898,4125–4145`; `core/settings_manager.rs:230–232,1171–1181`]

Tool description, verbatim. [`core/tools/context_fold.rs:26–39`]

```text
Manage your own context: fold finished work into a summary, restore it, or search inside folds.

Long tasks fill the context with tool output you no longer need verbatim: a search whose result you have used, a test run you have read, a dead end. Folding replaces such a stretch with a summary you write, which keeps the context small and the session going much longer. The original stays in the session; nothing is deleted.

Actions:
- status: shows how full the context is, the steps you can fold (each with an id, its size and a preview), where the next fold starts, and the folds in force.
- fold: replaces the steps from `from` to `to` (step or fold ids from status) with `summary`. `from` must be the oldest unfolded step, or the fold right before it to extend that fold. The user's messages inside the range are kept as they are.
- unfold: restores the steps behind `fold_id` when you need their exact content again.
- search: finds `query` inside the folded steps, so you can decide whether to unfold.

Guidelines:
- Folds go in order and should be few and large: each fold re-sends everything after its start without the prompt cache, so one fold over a long finished stretch is far cheaper than many small ones. Fold when a reminder asks, or when a large stretch of finished work is behind you, not after every step.
- Write the summary for yourself later: decisions and their reasons, file paths, exact identifiers, commands and their outcome, errors and how they were resolved, what is still open. Leave out narration.
- Do not fold work you are still in the middle of, or output you will need to quote exactly; the newest step can never be folded.
```

Parameters, before provider-specific schema processing. [`core/tools/context_fold.rs:75–97`]

```json
{
  "type": "object",
  "properties": {
    "action": {"type": "string", "enum": ["status", "fold", "unfold", "search"], "description": "What to do."},
    "from": {"type": "string", "description": "fold: id of the oldest step or fold to include."},
    "to": {"type": "string", "description": "fold: id of the newest step or fold to include."},
    "summary": {"type": "string", "description": "fold: what replaces the range; everything later steps need from it."},
    "fold_id": {"type": "string", "description": "unfold: id of the fold to restore."},
    "query": {"type": "string", "description": "search: text to look for inside folds, case-insensitive."}
  },
  "required": ["action"]
}
```

Runtime reads strings, trims them, and treats missing and non-string values as empty. Required action-specific fields are `from`, `to`, `summary` in that order for fold, `fold_id` for unfold, and `query` for search. Extra fields have no effect. Success is one text content block with no details, usage, tool additions or termination. Errors are tool execution errors. Exact early errors follow. [`core/tools/context_fold.rs:100–136,203–225`]

```text
context_fold is only available in the main session
{key} is required for this action
unknown action `{other}`; use status, fold, unfold or search
```

**notagent-lite difference.** For `fold`, a nonblank `summary` is sufficient. Omitted `from` and `to`
resolve to the oldest unfolded and newest finished steps. Explicit IDs retain their range checks.
The default covers the most finished work and leaves the smallest tail to rewrite.

**notagent-lite difference.** The dedicated `restore_to_file` action makes cache-preserving recovery
explicit and lets `unfold` keep its meaning of restoring context. Both take the `fold_id` of a fold in
force. The file holds the original entries in range order, with IDs, verbatim text, tool names and
arguments, tool results, images as one line with their MIME type and size, and any nested fold records. A second call for
the same fold and session in the same process reuses the file while it exists. Failed writes surface as
tool errors. Recovery to a file leaves the fold in force and appends only the ordinary tool exchange.

**notagent-lite difference.** The declaration uses these action and schema texts to steer exact-content
lookups toward the saved transcript and avoid a cache rewrite.

```text
- status: shows estimated context tokens, the default range, the steps available to fold, and active folds.
- restore_to_file: when you need exact content, save the transcript behind `fold_id` and use read or grep on the returned path. The fold stays in force and the prompt cache is preserved.
- unfold: restores the steps behind `fold_id` into the live context. This re-sends everything from the fold's start without the prompt cache unless the provider still has the restored prefix.
```

```json
{
  "action": {"type": "string", "enum": ["status", "fold", "restore_to_file", "unfold", "search"], "description": "What to do."},
  "fold_id": {"type": "string", "description": "restore_to_file or unfold: id of an active fold."}
}
```

```text
unknown action `{other}`; use status, fold, restore_to_file, unfold or search
```

**notagent-lite difference.** A fold carries a list of the tool results it hides, so the model can fetch
exactly the one its summary left out. The planner builds the list when it accepts the fold and stores it
as `index` in the fold record. The summary message shows it below the summary. A record without `index`
keeps its earlier bytes.

```text
Folded results (id, tool, arguments, ~tokens). context_fold with action "read" and entry_id returns one:
- {entryId} {tool} {arguments} ~{tokens}[ error]
{count} more, smaller result(s) are not listed; action "search" finds them.
```

- A line names the entry id of the result, the tool, and the scalar arguments of its call in one line of at
  most 80 characters.
- Results below 200 estimated tokens are not listed. Above 40 results, the list keeps the 40 largest in
  their order. The last line counts what is missing and is absent when nothing is.
- Results a context edit removed and the exchanges of `context_fold` itself are not listed.
- The list counts as part of the summary in the cache-saving check.
- `read` takes the `entry_id` of any entry inside a fold in force, also one that `search` named. It returns
  the call with its full arguments and the result. A text above 16,384 characters goes to a file, and the
  result names the path. The fold stays in force.

```text
- read: returns one folded result by its `entry_id` from that list or from a search match. A long result is saved to a file instead. The fold stays in force and the prompt cache is preserved.
Saved {entry_id} ({count} characters) to {path}. Use read or grep on this path.
{entry_id} is not inside a fold in force. Use an id from the list below a fold's summary or from action "search".
unknown action `{other}`; use status, fold, read, restore_to_file, unfold or search
```

**notagent-lite difference.** Summary guidance preserves the current task, exact evidence and lessons
that later work can use. It drops material already accounted for.

```text
- For your future self, keep the current goal and constraints, open work, decisions and reasons, paths with line numbers, exact identifiers and values, commands and outcomes, exact error strings and fixes, and lessons from dead ends. Omit narration, repeated reads, and logs whose results you have extracted.
```

The default system prompt includes these verbatim lines in the tool list and guidelines, respectively. A custom replacement prompt bypasses this assembly. [`core/tools/context_fold.rs:151–159`; `core/agent_session.rs:1443–1459`; `core/system_prompt.rs:84–133,164–187`]

```text
- context_fold: Fold finished work into your own summaries to keep the context small
- When a context reminder arrives, or a long stretch of finished tool work is behind you, fold it with context_fold in one piece, starting at the oldest unfolded step, with a summary that keeps every detail you still need. Do not fold after every step: each fold costs prompt cache.
```

**notagent-lite difference.** The description and default prompt ask the model to fold when reminded or
after a long finished stretch, using a summary alone. Avoid folding after every step and skip the
`status` round trip. A fold can share a reply with other tool calls to save a request.

## Entries and projection

These are JSONL shapes with example values. Each append uses a generated ID, the current leaf as `parentId` (JSON null at a root), and an ISO timestamp. `firstEntryId` and `lastEntryId` are inclusive raw entry IDs. The fold's own entry ID is the public fold ID. Readers default omitted `steps` and `foldedTokens` to zero. The reminder string is specified below, and `details` is omitted. [`core/context_fold.rs:32–61,384–394`; `core/session_manager.rs:104–119,181–209,1792–1806,1847–1865`; `core/agent_session.rs:3944–3965,4073–4108`]

```jsonl
{"type":"custom","id":"f1","parentId":"a4","timestamp":"2026-01-01T00:00:00.000Z","customType":"context_fold","data":{"firstEntryId":"a1","lastEntryId":"r3","summary":"Summary text.","steps":3,"foldedTokens":52000}}
{"type":"custom","id":"u1","parentId":"a5","timestamp":"2026-01-01T00:01:00.000Z","customType":"context_unfold","data":{"foldId":"f1"}}
{"type":"custom_message","id":"n1","parentId":"r4","timestamp":"2026-01-01T00:02:00.000Z","customType":"context_fold_reminder","content":"<verbatim rendered reminder>","display":false}
```

1. Follow `parentId` from the selected leaf and reverse. Resolve thinking/model from the path independently of folds. Notagent's current compaction projection emits retained entries in path order, the latest summary, then the post-checkpoint suffix. Its legacy projection emits the latest summary, the old `firstKeptEntryId` suffix before that checkpoint, then the post-checkpoint suffix. Use the **actual latest compaction on the branch** as the boundary in notagent-lite. In the legacy notagent projection, retained pre-checkpoint entries appear after the summary and can therefore pass the index-based fold boundary check, including older fold records if present in the retained suffix. [`core/session_manager.rs:693–753,810–875,894–912`]
2. In notagent's projected list, scan strictly after its last compaction item (or from zero). Map entry IDs to indices and collect valid unfold IDs in that suffix. Visit fold records chronologically. Skip missing/malformed data, unfolded IDs, missing endpoints, reversed intervals, and intervals ending at or after the record. For each overlap, accept only when the new range fully contains the old one. Remove covered folds from the active set, then sort by start index. An unfold deactivates the named record for the selected branch; a previously covered fold can reappear on replay when its covering fold is unfolded. Replay uses a set of unfold IDs from the entire suffix, so it does not require the unfold record to follow its target in a hand-edited log. [`core/context_fold.rs:93–114,121–173`]
3. Walk the projected entries once. At a fold start, emit the original raw `message.role == "user"` entries from inside the interval in order, then one synthetic summary, and continue after the inclusive end. Other entries in the interval have no model contribution. Outside intervals, dispatch entries through ordinary conversion, including compaction retention/elision. When any fold is active, notagent additionally hides `context_fold_reminder` custom messages earlier than the latest entry carrying `context_fold` data, even if that latest record is inactive or invalid. With no active folds, those reminders outside compaction return. [`core/context_fold.rs:398–442`; `core/session_manager.rs:914–958`]
4. Build the summary message below. Use the end entry's parsed timestamp in epoch milliseconds, with zero on parse failure. Normalize it to a provider-facing user message with one text block, dropping custom metadata at conversion. The summary is synthesized on each build and has no separate persisted message entry. [`core/context_fold.rs:444–456`; `core/session_manager.rs:923–931`; `crates/notagent-agent/src/harness/messages.rs:32–41,142–156,173–184`]

```json
{"role":"custom","customType":"context_fold","content":"[Folded context f1: 3 step(s), about 52000 tokens of earlier work, replaced by the summary below. context_fold with action \"unfold\" and fold_id \"f1\" restores it; action \"search\" looks inside it.]\n\nSummary text.","display":false,"details":{"foldId":"f1"},"timestamp":1767225600000}
```

## Steps and validation

Scan the eligible suffix. A raw `message` with role `assistant` closes the prior step and opens one, identified by that assistant entry's ID. A `toolResult` extends an open step's inclusive end; other explicit message roles close it. Non-`message` entries and missing/non-string roles are transparent. Ignore orphan results when no step is open. Always exclude the newest assistant step, even if a later user message closed it, and exclude steps wholly covered by an active fold. A preview collects tool call names in block order, joined by `, `, and the first nonempty whitespace-normalized text block clipped to 70 Unicode scalar values, joined by ` | ` if both are present. [`core/context_fold.rs:100–114,182–266`]

Step token totals sum the estimates of the assistant and attached results. Each message estimate is the ceiling of its UTF-16 size divided by four. Images count as 4,800 units. For assistants count text, thinking, and tool name plus compact JSON arguments. A fold's `foldedTokens` sums the estimates of all raw context-convertible entries in the range, including preserved user entries. It is a descriptive estimate of covered history, so it can exceed the actual savings. `steps` counts contained raw steps, including those previously folded. [`core/context_fold.rs:175–180,225–241,373–394`; `core/compaction/compaction.rs:261–307`]

Trim the summary and reject blank. Resolve `from` to the start of a foldable step or active fold, `to` to the end of one. Reject unknown IDs and reversed bounds. The boundary and newest-step exclusion follow from eligible ID resolution. The only legal starts are the oldest unfolded finished step and the start of the active fold with greatest end index before that step, if any. Either start permits an interval containing other whole folds. Reject a partial overlap and a range containing neither a whole step nor a whole fold. The source's extension rule also accepts `from == to == precedingFoldId` while a later step is foldable, effectively rewriting the same summary. Validate and append under the same session lock. [`core/context_fold.rs:268–395`; `core/agent_session.rs:4027–4032,4073–4087`]

Exact planner errors in evaluation order, with alternate diagnostics grouped by stage. The optional `{extend}` is empty or `, or at fold {foldId} to extend it`. [`core/context_fold.rs:306–383`]

```text
summary must not be empty: it is all that remains of the folded steps
{id} is already folded into {foldId}; name the fold instead, or unfold it first
{id} is not a foldable step or an active fold; list them with action "status". The newest step, the one making this call, cannot be folded.
{from} comes after {to}; give the older step as from
no finished steps to fold yet
folds go in order: start at {oldestId}, the oldest unfolded step{extend}. A fold further back would re-send everything after it without the prompt cache.
the range cuts through fold {foldId}; include all of it or none of it
the range contains nothing to fold
```

**notagent-lite difference.** The oldest-first and cache saving checks apply to both explicit and default
ranges. A refusal offers the summary-only call only when the same summary passes those checks with
default bounds. Otherwise it asks the model to continue until a reminder.

## Results and search

`status` emits these newline-separated templates in the displayed order, with the applicable alternatives. The token estimate sums the live messages. The window comes from the current model catalog entry, falling back to the session model snapshot. A window of zero means unknown. Percent is integer floor of saturating `tokens * 100 / window`. Step and fold headers include their count. Omit the fold section if empty and use only the first summary line in each fold row. [`core/agent_session.rs:408–410,4027–4071,5172–5184`]

```text
Context: about {tokens} tokens.
Context: about {tokens} of {window} tokens ({percent}%).
No finished steps to fold.
Foldable steps, oldest first ({count}):
- {stepId} ~{tokens} tokens: {preview}
The next fold starts at {stepId}.
The next fold starts at {stepId}, or at fold {foldId} to extend it.
Folds in force ({count}):
- {foldId} {steps} step(s), ~{foldedTokens} tokens folded: {firstLine}
```

**notagent-lite difference.** Status gives the default start and newest finished endpoint. The minimum
endpoint allowed by the cache guard is a poor target because it can leave a large tail to rewrite.

**notagent-lite difference.** Status always begins with `Context: about {tokens} tokens.`. Omitting
window size and percentage avoids anchoring the decision to fold on a fill ratio.

`fold` appends its record and marks context dirty. `unfold` requires a currently active fold, appends the tombstone and marks context dirty. The context change lands on the next provider request. Search walks active saved ranges in start order, then raw entries and their converted messages. Recursively collect string values separated by newlines, except fields named `id`, `timestamp`, or `toolCallId`. Match nonoverlapping substrings of the trimmed, lowercased query against lowercased text. Return at most 20 occurrences, including multiple hits in an entry. The source takes roughly 80 UTF-8 bytes either side of the match, clamps to character boundaries, and collapses whitespace. Unicode lowercasing can change byte offsets; notagent-lite must map match offsets back to the original text before clipping snippets. [`core/agent_session.rs:418–419,4073–4119`; `core/context_fold.rs:459–542`]

```text
Folded {steps} step(s), about {foldedTokens} tokens, into fold {id}. From your next request on, the summary stands in for them; unfold {id} restores them.
{fold_id} is not a fold in force; list them with action "status"
Unfolded {fold_id}. From your next request on, its steps are back in the context.
No match for "{query}" inside the folds in force.
{count} match(es) for "{query}":
- fold {foldId} (entry {entryId}): {snippet}
```

**notagent-lite difference.** File recovery reports the path and the cache tradeoff for live recovery.
Both actions use the active-fold lookup and report either the active IDs or that there is no active fold.

```text
Saved the transcript of fold {fold_id} to {path}. Use read or grep on this path. The fold stays in force and the prompt cache is preserved.
Unfolded {fold_id}. From your next request on, its steps are back in the context. The context is rewritten from the start of {fold_id}: up to about {rewrittenTokens} tokens are re-sent without the prompt cache, fewer if {fold_id} is only minutes old, because the provider may still hold the restored context from before it.
{fold_id} is not a fold in force. The folds in force are {ids}.
{fold_id} is not a fold in force. No fold is in force.
```

## Reminders, compaction and lifecycle

Before a model request, consume the dirty flag, rebuild the loop snapshot and agent state from the active leaf, then decide about a reminder and measure for auto-compaction. If the latest assistant carrying provider usage is the same message in both lists, correct its stale count by the estimated token delta through that assistant, inclusive. Estimate the trailing messages separately and clamp the total at zero. Provider usage excludes aborted, errored and zero-token responses. It uses positive totalTokens or the sum of input, output, cacheRead and cacheWrite. If no provider usage exists or the usage-bearing message changed, the source applies zero correction. The ordinary fullness check is strict `contextTokens > contextWindow - reserveTokens` (saturating subtraction and compaction enabled). [`core/agent_session.rs:3810–3852,3911–3968`; `core/compaction/compaction.rs:149–167,191–255`]

With folding enabled, use growth threshold `min(50000, floor(window / 4))` for a known window, or 50,000 when unknown. If the measured context is below threshold, reset the in-memory last-reminded mass to zero and exit. Otherwise calculate count, estimated token mass and first/last IDs of currently foldable steps. If mass has fallen below the stored watermark, reset it to zero. Require at least one foldable step and current mass at least watermark plus threshold. Store current mass, append a hidden reminder at the branch tail and deliver it in the same request if append succeeds. The watermark starts at zero on a new runtime and is independent of recorded reminder entries. Notagent-lite should commit a branch-local watermark only after a successful append and recover it from standing reminders on resume to avoid redundant reminders. [`core/agent_session.rs:412–417,534–538,601–602,3940–4014`]

Exact reminder in the source product, notagent. [`core/agent_session.rs:4011–4013`]

```text
[Context reminder: {count} finished step(s), about {mass} tokens, have built up since the last fold. Fold what the task no longer needs verbatim into one summary: context_fold with action "fold", from "{first}" up to at most "{last}". Keep in the summary what later work still needs: paths, exact values, decisions, open problems.]
```

**notagent-lite difference.** The reminder reports the count and estimated mass of the steps the next
summary-only fold will cover. It includes the step that is newest when the reminder is written, which
is finished by the time the model responds. A default fold also covers an adjacent reminder after the
endpoint so its text leaves the prompt with the work it describes. The hidden journal entry and the
growth watermark stay independent of that additional step. If a context edit hides the newest step,
the reminder waits until it can name a visible endpoint.

**notagent-lite difference.** The runtime folds on its own when a reminder goes unanswered. The global
setting `automaticFolding` controls this and is on by default; `/settings` shows it as "Automatic folding".
A project value has no effect.

- It is due where a second reminder would be: a reminder stands, no fold or unfold was accepted after it,
  and the unfolded work grew by the threshold once more. After an unfold the model gets a reminder first.
- It starts at the oldest unfolded step. The newest steps that together reach a fifth of the threshold stay
  verbatim. The oldest-first and cache-saving checks apply; when they refuse, the reminder comes instead.
- It takes no model request. In place of a summary it keeps the summaries of folds inside the range, the
  text the model wrote in each step (500 characters per step, the newest 12,000 in total), the paths that
  successful `edit` and `write` calls changed, and the list of folded results. Files a shell command
  changed are not named.
- The record carries `"automatic": true`. The chat shows one dim line for it, because no tool call does.
- It does not happen when the model cannot call `context_fold`, because the originals would be out of reach.

```text
Folded automatically because the context reminder went unanswered. No summary was written.

What you wrote during these steps, oldest first:
- {text}

Files changed with edit or write: {paths}
```

**notagent-lite difference.** Reminder template.

```text
[Context reminder: {count} finished step(s), about {mass} tokens, from "{first}" through "{last}". Call context_fold with action "fold" and a summary to fold all of them. Omit "from" and "to". Keep paths, exact values, decisions and their reasons, and open problems in the summary.]
```

A fold takes effect before the fullness check and needs no separate summarization request. Compaction preparation summarizes the same fold-enabled/disabled conversation projection, while selecting retained user input from raw entries. Successful compaction writes the ordinary checkpoint and rebuilds context. Older fold records stay on disk and cease applying beyond that checkpoint. Branching to before a fold, unfold, or checkpoint changes which operations are ancestors and replays the corresponding state. Resume rebuilds from entries and the current folding setting; disabling folding reveals history within the compaction window. [`core/agent_session.rs:3810–3852,4213–4267`; `core/compaction/compaction.rs:630–699`; `core/context_fold.rs:107–135`; `core/session_manager.rs:693–729,1936–1978,2064–2072`; `core/agent_session.rs:5018–5051`; `core/sdk.rs:67–72`; `crates/notagent/tests/context_fold_resume.rs:62–86`]

## Packed results

**notagent-lite addition.** With the experiment `packOutputs`, which is on by default, a large result does not stay in the context
in full until the next fold.

- Two requests carry the result in full. After that it becomes due if it has at least 8,192 characters, holds
  only text and carries no `<system_reminder>`. The tool does not matter.
- The context keeps the first and last 500 characters, cut at line ends, and a note with the entry ID.
  `context_fold` with action `read` and that ID returns the original.
- The change is an ordinary `context_edit` entry. The session file keeps the original, and folding,
  compaction, branching and resume see the same context. A fold lists a packed result with its original size.
- Packing re-sends what follows the first packed result without the prompt cache. It therefore waits until the
  removed tokens are at least twice the re-sent ones. The newest step does not count, because no cache holds it
  yet. At Anthropic's prices the rewrite is paid back after six requests.
- It does not happen in a request that carries a new fold or reminder, when the model cannot call
  `context_fold`, or when a payload hook can change the request.
- The extra cache breakpoint sits on the newest fold summary or packed result, whichever comes last.

```text
[Packed {tool} result: {count} characters, start and end below. context_fold with action "read" and entry_id "{entry}" returns all of it.]
{start}
[...]
{end}
```

## Prompt cache

The preserved object is the provider's **logical prompt prefix** in its own order: tools, system and converted conversation blocks preceding the first changed block, as applicable to the adapter. Compare serialized slices of those components, since fields and delimiters for the full HTTP request can occur in another order. Holding model, routing identity, system text, tool definitions, and serialization fixed, entries strictly before a plain fold's start pass through in the same order with the same content. Original entries remain addressable on disk. The full projected request still goes out. Only the unchanged prefix is eligible for reuse; the preserved user messages from inside the interval, summary, and remaining tail need processing from the first divergence onward unless a matching provider checkpoint already exists. Tail can include other finished work if the fold covers only part of the range, as well as the newest step and fold tool exchange. Oldest-first forces the front of consecutive plain folds to advance and protects earlier summaries in later requests. One large fold limits the frequency of rewrites. [`core/context_fold.rs:1–21,268–280,346–371,398–442`; `crates/notagent-agent/src/agent_loop.rs:550–581`]

- **Breakpoints are adapter-owned.** Native Anthropic adds cache control to system blocks, and to eligible tools when compatibility permits. The conversational breakpoint is on the final eligible block of the final emitted message only if that message is user-role. A last user string becomes a block array for the marker. Consecutive tool results become one user message. OpenRouter's Anthropic-compatible completions path marks system/developer, last tool and last eligible conversation content. These markers are independent of the fold boundary: in a usual post-tool request the moving message marker is after the fold; there is no explicit `before fold` marker. Native Anthropic's cache controls are disabled with retention `none`. [`crates/notagent-ai/src/api/anthropic_params.rs:145–174,375–425,430–490,640–699`; `crates/notagent-ai/src/api/openai_completions_compat.rs:89–95`; `crates/notagent-ai/src/api/openai_completions_params.rs:288–319,800–835`]
- **Cache loss is possible in notagent.** Replacing the prefix preceding the only conversation marker can eliminate a hit on that checkpoint even though earlier content is intact. Moving a marker off a string message also changes its serialized representation. Cache minimum lengths, retention expiry and provider lookup rules determine actual hits. OpenAI-style adapters use the configured session cache key where supported; the key does not make changed prompt contents reusable. Live cache reads for fold/unfold under specific models and account routing are **UNVERIFIED**. [`crates/notagent-ai/src/api/anthropic_params.rs:401–425`; `crates/notagent-ai/src/api/openai_responses.rs:175–187`; `crates/notagent-ai/src/api/openai_completions_params.rs:825–845`; `core/cache_stats.rs:8–13,144–160`]
- **Earlier invalidation can be self-inflicted.** Extending an existing fold rewrites from that fold's start. Unfold restores original messages or exposed inner folds from the named fold's start, and can reintroduce reminders before it. Current reminder suppression can also remove a previous reminder before a new fold's start. After unfolding an old range, a refold of that newly exposed oldest step can move the frontier backward. The setting toggle can change both the tool schema inventory and prompt text. Treat these as intentional or avoidable edit points, never as guaranteed hits. [`core/context_fold.rs:129–172,270–288,346–383,398–442`; `core/agent_session.rs:4088–4108,4125–4145`; `core/system_prompt.rs:102–133`]
- **Notagent-lite policy.** Keep reminder messages before the first real edit byte-stable. Elide a reminder only when an accepted active fold answers it and its position is at or after that fold's start; leave older prefix reminders alone and record no extra provider-visible metadata. Prefer a new oldest-first fold over extension; make extension and unfold explicit cache-reset decisions from the first changed block. Keep completed pre-boundary checkpoints stable on adapters with explicit controls, within their marker budgets. If useful, establish one at a legal provider block before the next fold start on a request **before** the rewrite, then reuse it across the fold. A marker first introduced after a rewrite can warm future requests only. Preserve the block representation of earlier messages as moving tail markers change. Use an earliest-difference comparison on normalized provider blocks to detect provider coalescing or any earlier mutation; keep grouping boundaries stable where supported and retain the longest demonstrably reusable prefix. Maintain the ordinary session key across fold/unfold. [Basis: `core/context_fold.rs:398–442`; `crates/notagent-ai/src/api/anthropic_params.rs:375–425`; `crates/notagent-ai/src/api/openai_responses.rs:175–187`]
- **Notagent-lite file recovery.** The next request keeps the entire prior logical prompt prefix. Its
  new blocks are the ordinary tool call and result, and the provider's tail breakpoint can move as usual.
  The saved summary header stays byte-identical across upgrades so existing folds replay unchanged.
  On upgrade, adapters that collapse tools replace the declaration in the request header. The Anthropic
  adapter with in-place tool changes enabled appends the single updated declaration to the existing prefix.

## Pi port and acceptance tests

Use Pi v3 JSONL unchanged, with regular `custom` entries for fold/unfold and `custom_message` for reminders. Use `appendCustomEntry` and the normal custom-message writer, with existing header, IDs, parent links, timestamps, compaction fields and message payloads. Keep original transcript entries intact. Stock Pi ignores fold/unfold records for model context but understands the hidden reminder as a custom message. Keep the synthetic message in memory and convert it through Pi's `CustomMessage` path to a user text block. [`packages/coding-agent/docs/session-format.md:3,24–30,165–185,236–246`; `packages/coding-agent/src/core/session-manager.ts:128–165,1311–1323`; `packages/coding-agent/src/core/messages.ts:157–184`]

Implement folding in the shared `buildSessionProjection` used by `buildSessionContext`, before final flattening, with source-entry provenance; derive legal bounds from ancestry and project ordinary entries through existing context edits. Pi emits its compaction summary and retained suffix with its own ordering. Use the actual branch checkpoint index to exclude the entire pre-compaction retained portion even though it appears after the summary in Pi's output. Keep Pi's existing behavior for `context_edit`, branch summaries, settings, v3 migrations, and unfurled sessions. Summarization must consume the same projection. Rebuild from the committed active leaf after tool results are persisted and before the next provider call; serialize fold mutations and validation against branch/compaction changes. Fail atomically on append failure. Notagent advances in-memory state before persistence and does not roll back on error. [`packages/coding-agent/src/core/session-manager.ts:466–516,521–586,1596–1606`; `packages/agent/src/agent-loop.ts:397–405`; `core/session_manager.rs:1681–1690`; `core/agent_session.rs:3926–3936,4073–4105`]

The chat renders `context fold` with `fold {from} .. {to}`, `unfold {fold_id}`, `search {query}`, or the action itself, plus the ordinary text result. Hidden reminder and summary messages have `display:false`. Transcript replay reads saved history, so earlier calls and results stay visible. The tree treats fold/unfold metadata as hidden bookkeeping in the default filter and shows `[custom: context_fold]` or `[custom: context_unfold]` when those entries are shown. [`core/tools/context_fold.rs:169–201`; `core/context_fold.rs:450–455`; `core/agent_session.rs:3944–3962`; `modes/interactive/interactive_mode/replay.rs:8–16,35–54,260–327`; `modes/interactive/components/tree_selector.rs:591–620,1055–1065`]

**notagent-lite difference.** The tool header uses `fold default range` for a summary-only fold,
`fold from {from}` or `fold through {to}` for a single bound, and `fold {from} .. {to}` for both
bounds. File recovery uses `restore_to_file {fold_id}`. See [Chat UI §4.13](chat-ui.md#413-context-fold).

Source tests pin replacement and pairing, newest-step rejection, verbatim user messages, unfold, extension, oldest-first, reminder removal, compaction boundary, search, disabled folding and reload. They also cover usage corrections, folded compaction input, folding before the fullness check, one reminder on sufficient growth and disabled resume. The cache suite tests reported usage statistics, including expected misses, healthy turns, compaction reset, model switch, unsupported providers and attribution. The Anthropic adapter fixture suite separately pins cache-retention payload variants. These suites do not assert fold-specific provider serialization or cache reads. The scan resets on compaction/branch summary, not on fold/unfold, and counts `min(previousPrompt, currentPrompt) - cacheRead` over 1,024 tokens; legitimate suffix rewrites can appear as waste. Annotate fold/unfold deltas and compare cache reads to the reusable prefix without suppressing earlier unexpected misses. [`crates/notagent/tests/context_fold.rs:115–390,404–476`; `crates/notagent/tests/context_fold_session.rs:39–263`; `crates/notagent/tests/context_fold_resume.rs:62–86`; `crates/notagent/tests/cache_stats.rs:107–274`; `crates/notagent-ai/tests/anthropic_params.rs:130–154`; `core/cache_stats.rs:128–185,217–245`]

Notagent-lite must test these invariants at the projection and serialized adapter boundaries, with model and request options fixed.

1. Identical entries, selected leaf and configuration produce byte-identical prompt components on repeated builds and after reload. Replaying fold/unfold never mutates previous JSONL lines or regenerates a summary ID/timestamp. [Basis: `core/context_fold.rs:121–173,444–456`; `core/session_manager.rs:914–931,1792–1806`]
2. A legal plain fold leaves serialized provider components up to its start byte-identical, including user content, tool arguments, signatures and pre-boundary marker placement. Exercise an older standing reminder, adjacent provider user blocks and grouped tool results. At the boundary the output contains preserved users in order, exactly one summary, and the correct tail. Verify same system bytes, tool bytes and routing key. [Basis: `core/context_fold.rs:398–456`; `crates/notagent-ai/src/api/anthropic_params.rs:315–425,640–699`]
3. Consecutive plain folds advance the earliest replaced raw entry and preserve preceding summaries. Extensions replace exactly their stated interval and may invalidate from its older start. Unfold restores surviving originals and inner folds as appropriate without rearranging the protected prefix or promising a previously stored cache hit. Assert all kept tool requests still have their matching results. Reject ranges or context edits that would orphan either half; raw role grouping alone does not validate call IDs. [Basis: `core/context_fold.rs:121–173,221–266,268–395`]
4. Rejected calls leave fold metadata, leaf, dirty flag, projection and reminder watermark intact. A normal tool error exchange may still append at the tail. Cover overlap, empty, reversed, in-flight, stale-branch and pre-checkpoint IDs, concurrent requests against stale status, malformed records and write failures. [Basis: `core/context_fold.rs:121–173,297–395`; `core/agent_session.rs:4073–4105`; `core/session_manager.rs:1681–1690`]
5. A fold cannot affect retained pre-compaction input. Resume and branches resolve only their ancestor records; disabling and re-enabling projection reads the existing records. Test corrected context usage before the compaction check and verify the retained suffix, reminder threshold and branch-local watermark. [Basis: `core/context_fold.rs:107–135`; `core/agent_session.rs:3810–3852,3920–4014`; `core/compaction/compaction.rs:203–255,630–699`]
6. Compare adapter requests before/after a plain fold, extension and unfold with cache enabled and disabled. Assert marker validity, checkpoint budget, and warm reusable-prefix eligibility independent of provider telemetry. A provider test with observable usage should measure protected-prefix reads and account for expected tail rewrites separately from unexpected earlier misses. [Basis: `crates/notagent-ai/src/api/anthropic_params.rs:157–174,401–425`; `core/cache_stats.rs:144–185,217–245`]
