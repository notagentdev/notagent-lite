# A1 audit — agent loop, session runtime, store, and compaction

This audit covers the local pi reference implementation and its session-format and compaction documentation. Findings are verified by tracing source paths. Focused in-memory checks also ran the extracted control-flow or projection functions for CORE-02, CORE-11, CORE-12, CORE-15, CORE-16, and CORE-18, with dependencies stubbed where needed. The review did not run a live provider or a full integration suite. Evidence paths below are relative to `packages/` of the [pi repository](https://github.com/earendil-works/pi) at commit `c11a73b`.

The largest design risks are split ownership of queue and transcript state, cancellation without a single commit boundary, and session replacement before the new runtime is ready. The biggest recurring cost is rebuilding the active projection from the full session on each model request.

## Agent loop and session lifecycle

### CORE-01 — A rejected request can leave the public loop stream open · major

**Evidence** — `agent/src/agent-loop.ts:47–69,80–108,228–251,412–417`; `agent/src/types.ts:182–189`; `ai/src/utils/event-stream.ts:35–40,60–88`.

**Scenario** — Run either streaming loop wrapper with an asynchronous `prepareRequest` that rejects after an auth lookup, or a custom stream function that rejects before producing an event stream. The underlying runner rejects, and the wrappers only attach a fulfillment handler. The detached promise rejects, and a consumer waiting for a terminal event or `result()` never gets one if the process stays alive. The stateful `Agent` has its own catch, so this failure concerns the lower-level public streaming entry points.

**Notagent-lite** should settle the iterator and result on every producer exit, with a typed terminal failure for rejected request preparation.

### CORE-02 — Abort during tools still advances the scheduler · major

**Evidence** — `agent/src/agent.ts:344–352,506–513`; `agent/src/agent-loop.ts:251–329,559–584,716–723,408–417`; `coding-agent/src/core/agent-session.ts:2616–2625`.

**Scenario** — While a tool is running, queue a steering message and abort. The tool can return an error or cancellation result, and the batch is still nonterminal unless every result sets `terminate`. The assistant response that requested it already finished with a non-abort stop reason. The loop then polls steering, commits the new user message, and invokes the next request with an already-aborted signal. A provider that honors the signal may prevent network traffic, but steering has already left the queue and gone into history.

**Notagent-lite** should finalize outstanding tool calls on abort and check cancellation before claiming input, committing it, or dispatching another request.

### CORE-03 — Clearing the queue can return input that will still be sent · major

**Evidence** — `agent/src/agent.ts:165–175,506–513`; `agent/src/agent-loop.ts:194–225,303–316`; `coding-agent/src/core/agent-session.ts:969–971,1185–1208,2584–2591`.

**Scenario** — The loop drains a steering message after a tool turn, then waits in next-turn preparation, for example during compaction. The session still lists the message as pending until `message_start`. Calling `clearQueue()` during that wait returns its text for restoration and clears both visible and underlying queues. The loop still holds the original message locally and commits it when preparation resumes. The caller can restore input that the agent goes on to use.

**Notagent-lite** should manage queued, reserved, committed, and cancelled input in one scheduler so clearing a reservation and acknowledging delivery are mutually exclusive.

### CORE-04 — Queue notifications can create invisible work · major

**Evidence** — `coding-agent/src/core/agent-session.ts:1103–1116,1185–1201,2405–2429,2584–2606`; `agent/src/agent.ts:307–330`.

**Scenario** — A synchronous queue-update listener clears the queue in response to a newly queued message. The session has already added the text to its preview but has yet to enqueue the actual message. The clear succeeds and reports an empty queue, after which the original enqueue resumes and adds the message to the agent queue without another update. More generally, the two queues are reconciled by user-message text, so a direct user message with the same text as pending input can remove that input from the preview before the actual queue item is delivered.

**Notagent-lite** should publish queue notifications after committing the queue mutation and derive previews from message IDs and delivery state.

### CORE-05 — Abort during prompt preflight can return before the prompt starts · major

**Evidence** — `coding-agent/src/core/agent-session.ts:1547–1555,1958–1964,2177–2210,2257–2277,2616–2633`.

**Scenario** — A prompt is awaiting an input extension or auth check. The preflight counter is positive, but the session run is still inactive. Calling `abort()` sees no active run to flag, and `waitForIdle()` returns because its predicate ignores preflight. After the check completes, the original call starts a run and resets the abort flag. The same gap lets a lifecycle operation proceed while an outgoing session still has an accepted prompt in preflight.

**Notagent-lite** should assign each accepted prompt a cancellation token and count it as active from preflight through settlement.

### CORE-06 — A session observer can make a message visible and then prevent its commit · major

**Evidence** — `agent/src/agent.ts:533–557,585–588,615–621`; `coding-agent/src/core/agent-session.ts:1103–1108,1211–1236,852–875`.

**Scenario** — A synchronous session subscriber throws on the first user `message_end`. The agent reducer has already pushed the prompt, and session observers earlier in the list may have seen it. Session persistence occurs after listener dispatch, so the prompt never enters the store. The agent then synthesizes a terminal error. The in-memory transcript and the canonical request projection disagree about whether the initiating message exists.

**Notagent-lite** should commit finalized messages before publishing their observations and isolate observer exceptions from run and persistence control flow.

### CORE-07 — Awaiting idle inside a terminal event listener deadlocks · major

**Evidence** — `agent/src/agent.ts:349–360,517–539,560–573,615–621`.

**Scenario** — An async `Agent.subscribe` listener waits for `agent.waitForIdle()` when it receives `agent_end`, for example to schedule the next prompt. The run awaits the listener, the idle promise is resolved by `finishRun()`, and `finishRun()` runs only when the executor returns. No participant can finish.

**Notagent-lite** should expose a post-settlement notification served outside the run's awaited control hooks.

### CORE-08 — A rejected progress callback can strand the tool batch · major

**Evidence** — `agent/src/types.ts:463,491–500`; `agent/src/agent-loop.ts:622–655,781–789,824–859`; `agent/src/agent.ts:542–565,615–621`.

**Scenario** — A tool calls `onUpdate`, an awaited listener rejects, and the tool then returns successfully. The first `Promise.all(updateEvents)` rejects and the catch awaits the same rejected promises again. The tool call never reaches result emission. In a parallel batch, the outer `Promise.all` also rejects without waiting for peers to settle, so other tool work can still be running as the agent emits a terminal failure and clears pending calls. The successful tool's return value is lost from the recorded batch.

**Notagent-lite** should handle progress delivery separately from tool outcomes and join every started tool before settling a batch.

### CORE-09 — A cancelled retry is reported as successful · major

**Evidence** — `coding-agent/src/core/agent-session.ts:1239–1255,1984–2001,2616–2625,3920–3929`; `agent/src/agent-loop.ts:453–465`.

**Scenario** — A transient error schedules a retry. After the retry starts a provider request, the user aborts and the provider returns an assistant message with `stopReason: "aborted"`. The retry-success test accepts `aborted`, emits `auto_retry_end` with `success: true`, and zeroes the counter. Run cleanup then has no remaining retry to report as cancelled.

**Notagent-lite** should derive retry events from explicit attempt outcomes and count cancellation separately from success.

## Context, compaction, and branch replay

### CORE-10 — A single context edit can orphan tool results · major

**Evidence** — `coding-agent/src/core/session-manager.ts:522–542,545–572,1381–1419`; `coding-agent/src/core/agent-session.ts:1308–1339`; `coding-agent/src/core/messages.ts:193–197`; `ai/src/api/transform-messages.ts:212–236`; `ai/src/api/openai-responses-shared.ts:253,452–467`.

**Scenario** — An extension omits a completed assistant message that issued a tool call, or replaces its content with plain text. The store validates the edited entry in isolation, and replay leaves the corresponding tool-result entry intact. The shared provider transform synthesizes missing results for surviving calls but passes through existing results with no surviving call. The Responses adapter then emits a `function_call_output` for an absent call ID. Recovery has its own explicit pairing logic, which ordinary edits bypass.

**Notagent-lite** should apply edits to validated tool exchanges and reject any projected request that contains unmatched results.

### CORE-11 — An invalid compaction anchor silently discards the retained tail · major

**Evidence** — `coding-agent/src/core/agent-session.ts:2982–3000,3021–3024,3323–3329,3345–3350`; `coding-agent/src/core/session-manager.ts:494–513,1282–1308`; `coding-agent/docs/session-format.md:123–135`.

**Scenario** — An extension returns a compaction result whose `firstKeptEntryId` is mistyped or comes from a sibling branch. The store appends it without establishing that the anchor is an eligible ancestor. Replay never toggles `foundFirstKept` and silently drops every pre-checkpoint entry, producing the same retained range as a deliberate retain-none checkpoint. The raw transcript still holds the missing messages.

**Notagent-lite** should validate checkpoint ancestry and cut boundaries before append, and represent intentional retain-none explicitly.

### CORE-12 — Legacy checkpoints can erase still-retained system state · major

**Evidence** — `coding-agent/docs/session-format.md:123–135`; `coding-agent/src/core/session-manager.ts:337–346,458–464,499–508,558–567`; `coding-agent/src/core/agent-session.ts:1836–1847`.

**Scenario** — Open a supported legacy checkpoint without `systemMessage`, with a system message in the retained range. Replay drops that retained system message unconditionally, even though the checkpoint supplies only the summary. For example, an old system message's opaque `content` disappears from the reconstructed context, and the ordinary prompt update rebuilds structured sections rather than restoring that historical content.

**Notagent-lite** should reconstruct a missing system checkpoint from the old branch prefix during compatibility replay or migration.

### CORE-13 — Physical-model compaction checks miss input added before dispatch · major

**Evidence** — `coding-agent/src/core/agent-session.ts:832–854,876–904,969–980,2011–2043,3121–3150`; `agent/src/agent-loop.ts:194–251`; `coding-agent/docs/compaction.md:36–49`.

**Scenario** — Start just below the threshold on a physical model, then submit a user prompt large enough to cross it while older turns could still be compacted. The fresh-run check uses the last assistant and the preceding projection, before the new message is appended. The same gap exists for a large steering message appended after next-turn preparation. The final request hook builds the complete projection but returns immediately for physical models. The request is dispatched without a compaction check for the newly added input. If the provider rejects it for overflow, recovery starts only after that failed request.

**Notagent-lite** should budget the finalized request, including newly admitted input and current prompt and tool declarations, before every dispatch.

### CORE-14 — A repeated summary can report the wrong checkpoint · minor

**Evidence** — `coding-agent/src/core/agent-session.ts:3021–3038,3347–3364`; `coding-agent/src/core/session-manager.ts:1282–1308,1542–1543`.

**Scenario** — An extension returns the same summary text on two compactions while advancing the kept boundary on the second. The store gives each checkpoint a distinct ID. Both compaction paths discard that ID and locate the first matching summary text in append order. The second `session_compact` event carries the first checkpoint's ID, boundary, and usage.

**Notagent-lite** should build committed-entry events from the entry or ID returned by the append.

### CORE-15 — Branch summaries omit all tool evidence · major

**Evidence** — `coding-agent/src/core/agent-session.ts:4169–4174,4233–4257,4283–4293`; `coding-agent/src/core/compaction/branch-summarization.ts:163–168,226–260,326–350`; `coding-agent/src/core/compaction/utils.ts:31–35,128–151`.

**Scenario** — On a branch, a tool returns the only copy of a test failure or inspection result. Navigate away with summarization before the assistant repeats that result in its own text. Branch preparation skips every tool result before budgeting and serialization. The summary request includes the command or tool arguments but never sees its output. Nested file operations carried solely by a tool result are omitted from file tracking as well.

**Notagent-lite** should include bounded, ID-linked result evidence and extract nested file operations before trimming summary inputs.

### CORE-16 — Zero or negative branch budget disables the limit · major

**Evidence** — `coding-agent/src/core/compaction/branch-summarization.ts:190–203,232–260,326–369`; `coding-agent/src/core/agent-session.ts:4233–4245`.

**Scenario** — Choose an 8,192-token model and leave branch-summary reserve at 16,384, or set the reserve exactly equal to the window. The computed history budget is negative or zero. Preparation only enforces positive budgets and adds the entire branch, including text that can exceed the model's whole context window. That input is serialized and submitted to the summarizer.

**Notagent-lite** should distinguish an explicitly unbounded internal mode from zero available budget and size the serialized request against the selected model.

### CORE-17 — Cancelling tree navigation can still move the leaf · major

**Evidence** — `coding-agent/src/core/agent-session.ts:2616–2625,3096–3098,4192–4227,4233–4251,4264–4328`.

**Scenario** — A `session_before_tree` handler awaits work and ignores its abort signal. The user aborts during that wait. If navigation was requested without a summary, or the handler supplies one, the default summarizer's aborted-result path is skipped. Navigation commits the new leaf or branch summary after the handler resolves, then returns `cancelled: false`.

**Notagent-lite** should check the operation's own abort signal and branch version immediately before committing navigation.

## Persistence and replacement

### CORE-18 — A cyclic parent link stalls session replay · major

**Evidence** — `coding-agent/src/core/session-manager.ts:619–626,630–674,1097–1124,390–415,1491–1500`.

**Scenario** — An imported JSONL session has a valid header and a final entry whose parent points to itself, or two entries whose parents point to each other. Loading accepts the objects and indexes the IDs. Building the active path walks the cycle indefinitely and keeps pushing entries, blocking the process and growing memory.

**Notagent-lite** should validate parent chains during import and bound every traversal with cycle detection.

### CORE-19 — A torn first write wedges later saves · major

**Evidence** — `coding-agent/src/core/session-manager.ts:1172–1217`; `coding-agent/src/core/agent-session.ts:1215–1236`.

**Scenario** — The first prompt flush creates the session file with `wx`, writes the header, and fails partway through the remaining records, for example when the disk fills. The append rolls back memory and leaves `flushed` false, while the partial file remains. Once storage is available again, the same manager's next qualifying append uses `wx` on that existing path and fails with `EEXIST`. A valid prefix on disk can also diverge from the manager's rolled-back state.

**Notagent-lite** should publish the initial journal atomically and make append failure recovery reconcile any partial on-disk record before retrying.

### CORE-20 — Opening an old session can truncate its only copy during migration · critical

**Evidence** — `coding-agent/docs/session-format.md:22–30`; `coding-agent/src/core/session-manager.ts:1041–1061,1097–1106,1136–1145`.

**Scenario** — Open a persisted v1 or v2 session. Migration triggers a rewrite using `openSync(path, "w")`, which truncates the original before serializing the migrated entries one by one. If the process stops or a write fails midway, the previously valid file is replaced by an empty file or a prefix. Later entries and whole branches can be lost by opening the session.

**Notagent-lite** should write and validate a replacement file before an atomic swap, keeping the original recoverable until the swap succeeds.

### CORE-21 — Resuming the active file can fork from a stale snapshot · major

**Evidence** — `coding-agent/src/core/agent-session-runtime.ts:186–197,215–242`; `coding-agent/src/core/agent-session.ts:1215–1236,2616–2625`; `coding-agent/src/core/session-manager.ts:1041–1061,1115–1124,1203–1217,1226–1234,1788–1805`.

**Scenario** — Call `switchSession()` with the active session file while a persisted response is streaming. The incoming manager opens the file before teardown aborts and awaits the outgoing run. The outgoing session then appends its final assistant message and any tool results to that same file. The replacement runtime uses the snapshot loaded before those appends. Its next prompt attaches to the stale leaf as a sibling of the just-settled work.

**Notagent-lite** should handle same-file resume as a no-op or reopen only after fencing and settling the outgoing writer.

### CORE-22 — Replacement failure leaves the runtime pointing at a disposed session · major

**Evidence** — `coding-agent/src/core/agent-session-runtime.ts:186–213,228–241,253–277,416–425`; `coding-agent/src/core/agent-session.ts:1481–1501`.

**Scenario** — Resume a valid file, but the asynchronous runtime factory rejects during initialization. The outgoing session has already been disposed, its extension contexts invalidated, and its event subscriptions removed. The runtime only assigns the replacement after the factory resolves. On failure its public session getter still leads to the disposed instance, with no rollback or rebind.

**Notagent-lite** should stage replacement before invalidating the outgoing session and make the handoff either commit a ready runtime or leave the old one usable.

### CORE-23 — Failed summarization attempts disappear from usage totals · major

**Evidence** — `ai/src/utils/retry.ts:254–303`; `coding-agent/src/core/compaction/compaction.ts:618–637,733–752,980–1019`; `coding-agent/src/core/agent-session.ts:3331–3347,3889–3917,4363–4394`.

**Scenario** — A summary request returns a transient error with nonzero usage, then the retry succeeds. The retry helper returns only the successful response and the callbacks emit status without recording usage. The summary stores only the returned usage. A split-turn compaction also loses a successful history request's usage if the subsequent turn-prefix summary fails before the checkpoint is saved. Session totals omit those calls even when the provider reports consumption.

**Notagent-lite** should write a usage record for each provider attempt with reported usage, independent of whether its output becomes a checkpoint.

## Recurring costs and API boundaries

### CORE-24 — Model requests rebuild history well beyond their retained context · major

**Evidence** — `coding-agent/src/core/session-manager.ts:390–432,476–514,545–572,1491–1517,1542–1544`; `coding-agent/src/core/agent-session.ts:832–875,963–980,1003–1009`.

**Scenario** — A long branched session keeps a small context after compaction. Every request still filters the complete file-entry array, including inactive branches, then traverses the raw active ancestry twice to recover settings and the kept range. A physical-model continuation normally projects once during next-turn preparation and again at request preparation. With a growing uncompacted active path and a request per appended turn, repeated local traversal alone grows quadratically across the session.

**Notagent-lite** should maintain an indexed, versioned active projection with cached branch settings and incremental invalidation for edits, checkpoints, and leaf changes.

### CORE-25 — Observers sit on the stream's per-delta path · major

**Evidence** — `agent/src/agent-loop.ts:424–449`; `agent/src/agent.ts:575–583,615–621`; `coding-agent/src/core/agent-session.ts:1211–1214,1396–1402`; `ai/src/utils/event-stream.ts:43–57,72–82`.

**Scenario** — Attach an extension that spends 10 ms processing each `message_update` and stream 1,000 deltas. The event loop awaits the extension once per delta before consuming the next event, creating roughly 10 seconds of serial observer work. A producer that continues pushing events queues them while the consumer lags. Tool progress also retains one promise per accepted update through the tool's completion, even when updates have already settled. See `agent/src/agent-loop.ts:824–851`.

**Notagent-lite** should coalesce display updates, bound progress buffers, and reserve awaited hooks for decisions that change execution.

### CORE-26 — Steady-state journal writes block the run on every finalized message · major

**Evidence** — `coding-agent/src/core/agent-session.ts:1215–1236`; `coding-agent/src/core/session-manager.ts:1184–1217,1226–1235`; `agent/src/agent-loop.ts:649–654,949–952`.

**Scenario** — A parallel tool batch returns many large outputs, or a prompt includes large image blocks. Result messages are emitted individually. Each finalized persisted message is stringified and appended synchronously in the event handler, so event-loop latency and result-batch completion include all the serialization and disk waits. This is per finalized entry, rather than per streamed delta.

**Notagent-lite** should use an ordered single-writer journal with bounded batches and an explicit commit acknowledgement before dependent work proceeds.

### CORE-27 — Repeated queue drains copy the entire remaining backlog · minor

**Evidence** — `agent/src/agent.ts:149–175,506–513`; `coding-agent/src/core/agent-session.ts:1110–1115,1185–1201,2405–2429`.

**Scenario** — Queue a large batch of follow-ups in one-at-a-time mode. Each drain slices off the first item by copying every remaining item. The session simultaneously splices its text list and publishes a fresh copy of both queue previews. Delivering the backlog performs quadratic queue bookkeeping even with constant-size prompts and replies.

**Notagent-lite** should use a head-index FIFO and publish backlog deltas or bounded snapshots keyed by stable IDs.

### CORE-28 — The session wrapper overwrites documented next-turn overrides · major

**Evidence** — `agent/src/types.ts:160–169,273–280`; `agent/src/agent-loop.ts:194–208,228–248`; `coding-agent/src/core/agent-session.ts:548–556,852–879,963–995`.

**Scenario** — An SDK caller supplies a next-turn hook that returns a different model and thinking level for the second request. The raw agent honors those fields. In an `AgentSession`, the wrapper calls the hook and then replaces both fields with live agent state. The later request wrapper also supplies the live state and reconstructs context from the store, discarding transient message-array changes returned only through the earlier hook unless they were separately persisted or reapplied. Behavior depends on hook placement and the enclosing wrapper.

**Notagent-lite** should expose one ordered request planner with explicit precedence for persisted transcript data, per-request overlays, and run configuration.

### CORE-29 — Store and event readers can mutate committed transcript objects · major

**Evidence** — `agent/src/agent.ts:280–287,469–473,585–588`; `coding-agent/src/core/agent-session.ts:1211–1236,1355–1368`; `coding-agent/src/core/session-manager.ts:439–451,552–572,1226–1235,1434–1436,1537–1544`.

**Scenario** — SDK code calls `getEntry()` and changes the content of an already appended user message. The returned entry is the indexed object and the store retains the original message by reference. Future projections and the live agent can see the changed content, while reopening the file yields the old content. Event delivery also exposes the same finalized object, and extension interception explicitly mutates it in place before persistence to keep the copies synchronized.

**Notagent-lite** should store immutable finalized records and require an explicit edit to change any later projection.

## Unverified suspicions

- Virtual routing can evaluate compaction against the routed model's window while reading settings for the selected virtual model and resolving a model again for the summary. The effect depends on router and configuration contracts. This audit did not establish that a specific supported route violates those contracts. See `coding-agent/src/core/agent-session.ts:609–626,832–838,876–907,3267–3281`.
- A wide tool schema or image-heavy turn can make the character heuristic diverge substantially from provider tokenization. The direction and magnitude depend on the adapter, so no universal error bound is claimed. See `coding-agent/src/core/compaction/compaction.ts:276–345`.

## Design rules for notagent-lite

- Give each run one owner for state transitions, including preflight, retry backoff, cancellation, and settlement.
- Give queued inputs stable IDs and explicit reservation, cancellation, and commit semantics.
- Finalize every started tool call exactly once and join the batch before the run settles.
- Keep observational callbacks off the scheduler's awaited path. Give blocking policy hooks a separate API.
- Commit finalized records before notifying observers and represent committed facts with immutable event payloads.
- Use the journal as the source of truth. Derive request context with a versioned projection and a well-defined request overlay.
- Validate the projected call/result graph after edits, branch changes, and compaction.
- Fit the final serialized request against the selected model, including newly admitted messages, system instructions, and tool declarations.
- Preserve complete checkpoint state and validate each cut anchor against the intended branch and tool-exchange boundary.
- Size summarization inputs after serialization and preserve bounded evidence from tool outcomes.
- Separate per-attempt billing records from outputs and context estimates.
- Use a single ordered journal writer with recoverable first publication, append failure handling, and atomic migrations.
- Stage session replacement, fence the outgoing writer, and bind observers only to the committed target.
- Validate imported entry IDs and parent links before replay.
- Make queue, projection, and statistics work proportional to changes in the active view wherever possible.

## Worth keeping

- Treat new prompts and continuation as separate operations, with model-message conversion at the request boundary. See `agent/src/agent-loop.ts:43–109,386–406` and `coding-agent/src/core/messages.ts:157–205`.
- Keep steering ahead of follow-ups and preserve the option to deliver queued messages one at a time. See `agent/src/agent-loop.ts:303–323` and `agent/src/agent.ts:149–175`.
- Validate tool arguments before execution, skip execution of truncated tool calls, and record a result for each skipped call. Preserve declared order when recording a parallel batch. See `agent/src/agent-loop.ts:273–286,481–509,646–654,716–778`.
- Keep append-only raw history with branch-local context edits and source IDs on projected entries. Save the first user prompt early enough to survive an interrupted first response. See `coding-agent/src/core/session-manager.ts:522–575,1172–1199,1381–1419`.
- Carry forward prior summary context and checkpoint the replayed system and tool state at compaction. Keep independently replaceable system-prompt sections. See `coding-agent/src/core/compaction/compaction.ts:872–899,980–1039`, `coding-agent/src/core/session-manager.ts:1282–1308`, and `coding-agent/src/core/system-prompt.ts:127–191,211–227`.
- Preserve raw failed attempts for inspection and remove failed attempt/result pairs from the model's retry context. Keep cancellable backoff and a bounded recovery attempt. See `coding-agent/src/core/agent-session.ts:1308–1340,3189–3216,3932–3975`.
