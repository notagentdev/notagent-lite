# A3 · Pi extension compatibility surface

Reference: coding-agent 1.6.0 in the [pi repository](https://github.com/earendil-works/pi) at commit `c11a73b`. Paths in this report are relative to its `packages/coding-agent/`. `types`, `runner` and `loader` refer to the corresponding files under `src/core/extensions/`. `session`, `runtime`, `resources` and `packages` refer to `src/core/{agent-session,agent-session-runtime,resource-loader,package-manager}.ts`. `loop` is `../agent/src/agent-loop.ts`. The source governs when guide and implementation differ.

## Event dispatch

`pi.on(event, handler): () => void` appends a registration and returns an idempotent unsubscriber (types:1641–1718, loader:283–297). Except for project trust, handlers receive `(event, ctx: ExtensionContext)` and may return a result or void, synchronously or asynchronously. Every event includes its literal `type` in addition to the fields below. “Notify” means void with discarded return values and no return-based veto. Within one emission handlers are awaited serially, by final extension order, then by registration order within each extension. Each emission snapshots its handlers. Separate emissions may overlap. Most failures are reported and dispatch advances, with the tool and shell exceptions below (runner:277–279, 1108–1136, 1261–1309).

### Session and resources

| Event and declaration | Additional payload | Result and combination | Emission point |
| --- | --- | --- | --- |
| `project_trust` (types:726, 1651) | `cwd: string` | `{trusted: "yes" or "no" or "undecided", remember?: boolean}`. First decisive result wins, undecided and errors fall through. | Pre-trust extension pass before project-local settings/resources take effect when resolving undecided project trust. Uses the reduced `ProjectTrustContext`. See `src/core/project-trust.ts:57` and runner:303. |
| `session_start` (types:781, 1656) | `reason: "startup" or "reload" or "new" or "resume" or "fork", previousSessionFile?: string` | Notify. | After binding core and mode UI. Replacements start after outgoing shutdown and before `withSession`. Before resource discovery (session:3448, 3867, runtime:186–213). |
| `resources_discover` (types:751, 1652) | `cwd: string, reason: "startup" or "reload"` | `{skillPaths?: string[], promptPaths?: string[], themePaths?: string[]}`; concatenate each list, retaining contributing extension identity. | After start and MCP diagnostic, including replacements with reason `startup`. Load paths relative to the session cwd (extension directory is source metadata) and rebuild system prompt afterwards (session:3450–3476, runner:1491). |
| `session_info_changed` (types:790, 1657) | `name: string or undefined` | Notify. | After normalized name changes, including clearing it. Dispatch is detached (session:4100–4121). |
| `session_before_switch` (types:797, 1658) | `reason: "new" or "resume", targetSessionFile?: string` | `{cancel?: boolean}`; first cancel stops dispatch and vetoes replacement. | On outgoing session before teardown for new/resume (runtime:152, 215–278). |
| `session_before_fork` (types:804, 1662) | `entryId: string, position: "before" or "at"` | `{cancel?: boolean, skipConversationRestore?: boolean}`; first cancel vetoes. The runtime consumes only cancel. | On outgoing session before creating/replacing the fork (runtime:169, 280–367). |
| `session_before_compact` (types:811, 1666) | `preparation: CompactionPreparation, branchEntries: SessionEntry[], customInstructions?: string, reason: "manual" or "threshold" or "overflow", willRetry: boolean, signal: AbortSignal` | `{cancel?: boolean, compaction?: CompactionResult}`; first cancel vetoes, otherwise last truthy returned object wins wholesale. | After preparation, before generating and persisting compaction, manual and automatic. Custom result supplies summary, first kept entry ID, token count before compaction, optional usage and details (session:2967, 3295). |
| `session_compact` (types:824, 1670) | `compactionEntry: CompactionEntry, fromExtension: boolean, reason` as above, `willRetry: boolean` | Notify. | After successful persistence and context update, before any overflow retry (session:3032, 3358). |
| `session_compact_failed` (types:835, 1671) | `reason` as above, `errorMessage?: string, aborted: boolean, willRetry: boolean, fromExtension: boolean` | Notify. | Compaction failure/abort paths before returning or rethrowing; a veto is a separate path (session:3072, 3201, 3399). |
| `session_shutdown` (types:850, 1672) | `reason: "quit" or "reload" or "new" or "resume" or "fork", targetSessionFile?: string` | Notify. Awaited during teardown. | Replacement first aborts and settles old activity, then dispatches before disposal. Reload dispatches before invalidation and loading settings/resources. Quit uses the runtime shutdown path (runner:266, runtime:186, 430–448, session:3839). |
| `mcp_servers_change` (types:770, 1673) | `servers: RegisteredMcpServer[]` | Notify. | Each registry change after binding, dispatched without await. Factory-time registrations are enumerated at start with `pi.getMcpServers()` (runner:468–473). |
| `session_before_tree` (types:858, 873, 1674) | `signal: AbortSignal, preparation: {targetId: string, oldLeafId: string or null, commonAncestorId: string or null, entriesToSummarize: SessionEntry[], userWantsSummary: boolean, customInstructions?: string, replaceInstructions?: boolean, label?: string}` | `{cancel?: boolean, summary?: {summary: string, details?: unknown, usage?: Usage}, customInstructions?: string, replaceInstructions?: boolean, label?: string}`; first cancel vetoes, otherwise last truthy object wins wholesale. | After navigation preparation and before summary generation or changing leaf. Supplied summary is used when summaries were requested (session:4202–4235). |
| `session_tree` (types:880, 1678) | `newLeafId: string or null, oldLeafId: string or null, summaryEntry?: BranchSummaryEntry, fromExtension?: boolean` | Notify. | After navigation commits and refreshes context/tools (session:4314–4325). |

All four `session_before_*` events use the same reducer (runner:1099–1136). Their asynchronous handlers delay the operation even when they return void.

### Input, agent and provider

| Event and declaration | Additional payload | Result and combination | Emission point |
| --- | --- | --- | --- |
| `input` (types:1200, 1718) | `text: string, images?: ImageContent[], source: "interactive" or "rpc" or "extension", streamingBehavior?: "steer" or "followUp"` | `{action:"continue"}`, `{action:"transform",text:string,images?:ImageContent[]}`, or `{action:"handled"}`. Chain transforms, omitted images retain previous, first handled consumes prompt. | Eligible extension slash commands first. Then input before skill/template expansion, queuing and model/auth preflight. Idle prompts have no streaming behavior (session:2177–2269, runner:1537). |
| `before_agent_start` (types:961–986, 1692) | `systemPrompt: string` getter, mutable `systemPromptOptions: NormalizedBuildSystemPromptOptions`; either `{messageType:"user",prompt:string,images?:ImageContent[]}` or `{messageType:"custom",message:CustomMessage}` | `{message?: Pick<CustomMessage,"customType" or "content" or "display" or "details">, systemPrompt?: string}`; collect messages in order and chain options edits, returned prompts set `forceSystemPrompt` with later overrides winning. | After input expansion/preflight and any prompt-time compaction, for a new user run or idle triggered custom run, before starting the loop. `ctx.getSystemPrompt()` reads current options during this dispatch (session:2020, runner:1439). |
| `agent_start` (types:989, 1696) | None. | Notify. | At each loop start or continuation, resets turn index, before first turn (session:1372, loop:126, 155). |
| `turn_start` (types:1087, 1705) | `turnIndex: number, timestamp: number` | Notify. | Zero-based, before queued messages and request processing in that turn (session:1378, loop:126–130, 216–222). |
| `context` (types:911, 1679) | `messages: AgentMessage[]` | `{messages: AgentMessage[]}`; chain from cloned transcript with systems hidden. In-place array edits or object mutations are observable. A changed conversation replays effective system/tool state into a leading message; unchanged identity/order retains system placements. | Per model turn, before conversion/provider dispatch and before `context_with_system` (runner:281–301, 1317, `src/core/sdk.ts:428`, loop:399). |
| `context_with_system` (types:921, 1680) | `messages: AgentMessage[]` | Same return shape; full transcript chained, including in-place edits. Reports leading system message removal and honors output. | After all `context` handlers and restoration. Converted/sent afterwards (runner:1348, loop:399–408). |
| `before_provider_request` (types:927, 1685) | `payload: unknown` | Any non-`undefined` return replaces the payload for the next handler/request. | During provider-specific payload preparation, before sending (runner:1380, `src/core/sdk.ts:374,424`). |
| `before_provider_headers` (types:937, 1689) | `headers: ProviderHeaders` | Void; shared header object is mutated in place and `null` deletes a header. | Once the transport assembles headers and before sending, where supported (`src/core/sdk.ts:353`, runner:1411). |
| `after_provider_response` (types:946, 1690) | `status: number, headers: Record<string,string>` | Notify. | On each observed HTTP response, including retry/error responses where supported, before consuming a successful stream (`src/core/sdk.ts:379`). |
| `provider_stream_event` (types:953, 1691) | `provider: ProviderId, api: Api, model: string, data: unknown` | Notify. | Parsed provider event before normalization, for transports that call the hook (`src/core/sdk.ts:388`). |
| `message_start` (types:1104, 1707) | `message: AgentMessage` | Notify. | On core loop emission of a starting user/custom message, assistant or tool result, before updates/end. Direct or deferred custom-message appends outside the loop emit only to session subscribers (session:1104, 1390, 2513–2537, loop:126–130, 430, 949). |
| `message_update` (types:1110, 1708) | `message: AgentMessage, assistantMessageEvent: AssistantMessageEvent` | Notify. | During normalized assistant streaming, after start and before end (session:1396, loop:430–464). |
| `message_end` (types:1117, 1709) | `message: AgentMessage` | `{message?: AgentMessage}`; replacements chain, must retain original role, wrong role reported and skipped. | On finalization before session persistence/downstream use. Replaces original message in place and normalizes missing content for conversational roles (session:1212, 1403–1421, runner:1163). |
| `turn_end` (types:1094, 1706) | `turnIndex: number, message: AgentMessage, toolResults: ToolResultMessage[], messageEntryId: string, toolResultEntryIds: string[]` plus boundary fields below. | Boundary reducer. `continue:true` requests another provider call when possible. | After assistant and tool-result entries are persisted, before deciding next turn in normal finish hook. Fallback dispatch on core turn-end can commit entries but its continuation result is discarded (session:909–959, 1385–1389). |
| `agent_end` (types:994, 1697) | `messages: AgentMessage[]` | Notify. | Per core loop end, after final turn end, before session-level retry/compaction/queue/settle handling (loop:262–329, session:1376). |
| `agent_before_settle` (types:1057, 1698) | Boundary fields below. | Boundary reducer; may append entries or request another provider call. | When activity otherwise settles after retries, automatic compaction and queued work. A continuation can take the run around again (session:1980–2124). |
| `agent_settled` (types:1062, 1702) | `aborted: boolean` | Notify. | After final continuation/queue handling and when activity has settled. New actions from these handlers can be deferred until emit finishes (session:1143–1165, 2001, 2178). |
| `cache_warming_decision` (`src/core/cache-warmer.ts:39–46`, types:1681) | `warmCost: number, missCost: number, continuationProbability: number, action: "warm" or "stop"` | `{action?: "warm" or "stop"}`; last defined override wins, same proposed event passed to all handlers. Stop ends warming until next real request. | Timer refresh after policy evaluation, before send, with validity/deadline rechecked after dispatch (`src/core/cache-warmer.ts:228–261`, runner:1140). |
| `model_select` (types:1163, 1713) | `model: Model<any>, previousModel: Model<any> or undefined, source: "set" or "cycle" or "restore"` | Notify. | After selection applies and persists, awaited for set/cycle; restore is declared but current call sites only send set/cycle (session:2639, 2678, 2743, 2771). |
| `thinking_level_select` (types:1171, 1714) | `level: ThinkingLevel, previousLevel: ThinkingLevel` | Notify. | On effective level change after selection/clamping, detached (session:2780–2810). |
| `ui_prompt_start` (types:1071, 1703) | `reason: "ui_prompt", kind: UIPromptKind, title?: string` | Notify. | Microtask on outermost prompt opening with bound UI; does not gate opening (runner:577–625). |
| `ui_prompt_end` (types:1079, 1704) | Same; kind/title come from the first outer prompt. | Notify. | Microtask once the entire overlapping prompt group resolves/rejects (runner:594–625). |

The normal registry stream path constructs headers before provider payload hooks. The transport controls hook coverage and retry behavior. Raw stream hooks run before normalized assistant updates, and awaited hooks can delay transport progress. Cache warming is a separate timer path (`../ai/src/models.ts:892–924`, `../ai/src/api/anthropic-messages.ts:790`, `docs/extensions.md:351–359,846–910`). `UIPromptKind = "select" | "confirm" | "input" | "editor" | "custom"` (types:1068).

Boundary payload (types:999–1059): `{entries: SessionBoundaryDraft[], continue: boolean, outcome: "completed" | "aborted" | "error", context: {contextEntries: ProjectedSessionEntry[], contextMessages: AgentMessage[], llmMessages: Message[], pendingMessages: AgentMessage[], canContinue: boolean}}`. Handler return `{entries?: SessionBoundaryDraft[], continue?: boolean}` replaces each supplied field, with defaults empty/false. Rebuild preview after each handler, report invalid drafts, allow later recovery and discard still-invalid final drafts. Draft variants are `{type:"custom",customType,data?}`, `{type:"custom_message",customType,content,display,details?}`, `{type:"context_edit",targetId,replacement}` and `{type:"compaction",summary,firstKeptEntryId,details?,usage?}`. Custom type, target and summary are strings, content is string or text/image blocks, display is boolean, data/details are unknown, replacement is `ContextEditEntry["replacement"]`, first-kept ID is string or null and usage is `Usage`. Continuation cannot veto normal subsequent work (runner:1048, session:943–959, 2102–2120).

### Tool dispatch and local shell

| Event and declaration | Additional payload | Result and combination | Emission point |
| --- | --- | --- | --- |
| `tool_execution_start` (types:1123, 1710) | `toolCallId: string, toolName: string, args: any, parentToolCallId?: string` | Notify. | Before lookup/preparation, including immediate failures (loop:494, 552, 603; session:790–825 for nested). |
| `tool_call` (types:1222–1295, 1715) | `toolCallId: string, toolName, input, parentToolCallId?: string`. Built-ins discriminate `bash/powershell/read/edit/write/grep/find/ls` to corresponding `*ToolInput`, custom string names use `Record<string,unknown>`. | `{block?: boolean, reason?: string, terminate?: boolean}`. First block vetoes with error tool result, batch stops early only when every finalized call terminates. Mutate validated input in place. Last truthy non-block result has no effect at the caller. A throw skips later handlers and fails that tool. | After prepare and schema validation and before execute, including nested calls. Unknown, invalid, already-aborted or truncated calls can skip it (session:723, runner:1261, loop:715–774). |
| `tool_execution_update` (types:1133, 1711) | `toolCallId: string, toolName: string, args: any, partialResult: any, parentToolCallId?: string` | Notify. | From execute's update callback. Updates started before resolution drain before finalization (loop:780–795, 824–858). |
| `tool_result` (types:1298–1370, 1716) | Same call identity, with `input: Record<string, unknown>`, plus `content: (TextContent or ImageContent)[], details` (built-in `*ToolDetails` where defined, otherwise undefined/unknown), `structuredContent?: JsonValue, isError: boolean, usage?: Usage`. | `{content?, details?, structuredContent?, isError?, usage?}` with matching field types; chain supplied fields. Replacing content drops omitted structured content. The downstream core uses nullish fallback, so explicit null structured content can be lost. | After executed tool resolves or throws, before resulting images are normalized and execution end. Immediate prep failures bypass it (session:748–788, loop:559–579, 862–904, runner:1202). |
| `tool_execution_end` (types:1144, 1712) | `toolCallId: string, toolName: string, result: any, isError: boolean, durationMs?: number, parentToolCallId?: string` | Notify. | After finalization including block/failure. Top-level results then emit message start/end. Duration covers execute when invoked (loop:824–858, 922–951). Parallel tool completions can interleave while top-level result messages retain tool-call order (loop:592–664). |
| `user_bash` (types:1182, 1717, 1495) | `command: string, excludeFromContext: boolean, cwd: string` | First valid `{operations:BashOperations}` or `{result:BashResult}` wins; void uses next handler or default shell. Errors or invalid results report and reject rather than executing locally. | Interactive `!` / `!!` and RPC bash before execution, separate from model tool hooks (`src/modes/interactive/interactive-mode.ts:7243`, `src/modes/rpc/rpc-mode.ts:580`, runner:1281). |

Nested calls emit execution lifecycle and interception events with a parent ID and generated child ID, without sibling top-level result messages. See types:393–421, runner:980–1007 and session:790–825. Core may choose sequential execution for an entire batch when any call requests it (loop:525–532).

## API behavior

The declarations in the appendix give every member with its defining line. A factory is `(pi: ExtensionAPI) => void | Promise<void>` (types:2102). A factory can register handlers, tools, commands, flags, renderers, providers and servers. Core session actions are initially throwing stubs until bound, except the initial tool refresh stub. Register deferred session work in `session_start`. The initial API can still use independent utilities such as `exec` and the event bus. The API is invalidated on teardown. See loader:164–253, 255–575 and runner:422–545, 735–746.

| Members | Observable semantics |
| --- | --- |
| `on`, `registerTool` | Event dispatch and tool contract are described in their own sections. Registration under an existing name in the same extension replaces the tool. Dynamic registration triggers a registry refresh (loader:283–312). |
| `registerCommand`, `getCommands` | Register a non-empty name and required async handler; optional argument completions can be sync/async and return null. Handler takes the argument tail and command context. Duplicate names get numbered invocations (e.g. `name:1`, `name:2`), and further collisions get a free suffix. Extension commands precede template expansion, can run while streaming and own any resulting prompt. The list includes resolved extension commands, templates and `skill:<name>` entries with source metadata. Built-in command presentation is handled separately by modes (loader:314, runner:826–876, session:2184, 3528–3555). |
| `registerShortcut` | TUI keyboard shortcut with ordinary event context. Lower-cased for conflict resolution. Protected app bindings win, then first extension wins. Re-registration for the same key within one extension replaces the map entry. Headless modes have no terminal shortcut dispatch (loader:331, runner:685–729). |
| `registerFlag`, `getFlag` | Registers CLI `--name` of type boolean or string and optional matching-typed default. CLI parsing first collects unknown long options, then validates against loaded flags. Presence sets a boolean true; a string flag requires a value. Reads return undefined for names the calling extension never registered, otherwise use shared parsed value or default. Runner metadata picks the first declaration, but CLI value validation builds a last-declaration map. Reload carries previous values (loader:342–391,563–565, runner:665–682, `src/cli/args.ts:249–260`, `src/core/agent-session-services.ts:83–127`, session:3839–3865). |
| `registerMessageRenderer`, `registerEntryRenderer` | Custom-type rendering of custom messages or custom entries. First loaded extension with matching renderer wins. Custom entries remain persistence-only, and render callbacks are for interactive presentation. UI helpers supply keybinding hint methods (loader:362,375, runner:787–795,816–824, types:1564–1619). |
| `registerMarkdownTransformer` | One per extension, chained in load order before TUI rendering, filtered by message type. Default types are user, assistant, assistant-thinking. Options can also select custom, summary and changelog (loader:367, runner:797–805, types:1578–1601). |
| `registerToolRenderer` | Register resolver middleware in load and registration order. `next()` delegates to later resolvers, then registered/base renderers, including a chance to draw unregistered calls (loader:381, runner:808–814). |
| `sendMessage` | Fire-and-forget from `pi`. Custom message can be shown according to `display` and can contribute context. `nextTurn` queues for the next new turn. During streaming, default steer or explicit follow-up unless `triggerTurn:false`, which defers persistence to a safe boundary. Idle `triggerTurn:true` starts a custom run; idle default appends immediately. Action rejections go to the extension error reporter (session:2475–2537,3559–3567). |
| `sendUserMessage` | Fire-and-forget user prompt with source `extension`. Joins text blocks with newlines and forwards image blocks. Can queue steer/follow-up while running, where a delivery mode is required unless the input is handled or otherwise deferred by the host. Command/template/skill expansion defaults off. Input can still consume or transform it (session:2547–2576,3568–3575). |
| `appendEntry` | Persist typed custom data on current branch and notify session subscribers of the append. State-only entry, excluded from LLM context (session:3577–3583, types:1804). |
| `setSessionName`, `getSessionName`, `setLabel` | Update/read normalized session display name and set/clear entry label. Name changes can emit `session_info_changed`. Labels are persisted as changes (session:3584–3592,4100–4121). |
| `exec` | Spawn program with argv and no shell. Defaults to extension session cwd, overridden by `opts.cwd`. Supports signal, milliseconds timeout and combined output byte cap. Returns `{stdout,stderr,code,killed,truncated}`; process errors are represented as failed executions. Invalid cap rejects (loader:425, `src/core/exec.ts:17–64,78–155`). |
| `getActiveTools`, `getAllTools`, `setActiveTools` | Read names declared to model, all configured tool metadata, or replace active set by name. Unknown and non-declarable names are ignored. Callable tools are a separate projection; active changes rebuild the system/tool state (session:1584–1655,3593–3598,3766–3769). |
| `getSettings` | Copy of merged effective settings, including overrides (types:1829, session:3595). |
| `setModel` | Returns false if no provider auth configured, otherwise applies selected model and returns true; selection can reject. Persists selection and may clamp thinking level before `model_select` (session:2654–2678,3599–3603). |
| `getThinkingLevel`, `setThinkingLevel` | Read or set effective thinking level, clamped to allowed values for the model; persists changes and dispatches level change (session:2780–2810,3604–3605). |
| `registerProvider`, `unregisterProvider` | Native `Provider` object or named compatibility config. Queue before binding, apply to model runtime afterwards and refresh current registry selection. Config can add models, override endpoint/auth/headers, add OAuth and register custom streaming. Removing restores the applicable underlying registry state per model-runtime semantics. Absent config for string form throws (types:1859–1931,1988–2099, loader:470–483, runner:475–565, session:3642–3652). |
| `registerMcpServer`, `unregisterMcpServer`, `getMcpServers` | Validate config, clone it, key by name and record owner. Reject cross-owner duplicate names and namespace conflicts. Unregister is owner-scoped. List exposes registrations for the MCP connector. Changes after bind publish `mcp_servers_change`; factory registrations are handled at start (loader:485–512, runner:468–473, `src/core/mcp-servers.ts`). |
| `registerVirtualModel`, `unregisterVirtualModel` | Add/remove by provider/id. Virtual route receives typed request, fresh live extension context and branch state. Definitions register after bind and refresh model registry selection (loader:514–528, session:3654–3660, types:1982). |
| `events` | Shared bus with `emit(channel:string,data:unknown):void` and `on(channel:string,handler:(data:unknown)=>void):()=>void`. Listeners start in bus order and async completion is detached. Errors reported by extension wrapper. Active subscriptions are tracked and removed at runtime invalidation (loader:164–253,530–554, `src/core/event-bus.ts:3–32`). |

### Context and command context

`ExtensionContext` accessors check the runner lifetime. `ui`, `mode`, `hasUI`, `cwd`, `sessionManager` and `modelRegistry` expose mode UI, working directory, a read-only session-manager type and model registry. `mode` is `tui`, `rpc`, `json` or `print`. CLI `hasUI` is true for TUI/RPC. `model` and `scopedModels` resolve current model and configured scope (empty for unrestricted). `thinkingLevel` reads current state, `signal` is the current agent abort signal, and `isIdle()`, `isProjectTrusted()` and `hasPendingMessages()` read host state. `abort()` requests cancellation and `shutdown()` signals graceful shutdown through mode binding. `getContextUsage()` estimates model context or returns undefined when unavailable (tokens/percent may be null). `compact(options?)` starts manual compaction asynchronously with instructions and success/error callbacks. `getSystemPrompt()` returns the effective prompt, with a live transform view in `before_agent_start`. See runner:896–973,1439–1452 and session:3607–3639.

`ExtensionCommandContext` adds `getSystemPromptOptions()` for base construction options and `waitForIdle()` for the bound host's streaming wait. `newSession()` can set parent file and asynchronously initialize the new manager before binding/starting extensions. `fork()` defaults to before the target and can fork at it. `navigateTree()` can request a summary, custom instructions, replacement of summary instructions and a label. It changes the active branch without replacing the runtime. `switchSession()` resumes a file. `reload()` restarts resources and extensions in place and is rejected while streaming or compacting at the session layer. All four navigation/replacement methods return `{cancelled:boolean}`. TUI bindings also update interactive state and can prompt for summary/transition decisions; print/JSON and RPC bind the operations directly to runtime/session logic (runner:1009–1045, runtime:215–367, session:3831–3872, `src/modes/interactive/interactive-mode.ts:2156–2201`, `src/modes/print-mode.ts:96–124`, `src/modes/rpc/rpc-mode.ts:339–362`).

On new/fork/switch success, `withSession` executes after rebinding and startup with the new `ReplacedSessionContext`, which adds promise-returning message methods. A saved old `pi` or guarded `ctx` throws after replacement or reload. Register new work with the newly bound context; there is no `withSession` option for reload. An SDK host must bind mode callbacks to get session control. Unbound command methods are async no-ops, with navigation returning `{cancelled:false}` (runner:568–574,735–746, runtime:186–213, session:4556–4564).

### UI behavior by mode

Print and JSON share the no-op UI (runner:332–362). In the RPC column “stub” means the same fallback unless specified. RPC wire messages and replies are described in `docs/rpc-extension-ui.md` and `src/modes/rpc/rpc-mode.ts:95–315`. UI declarations are in the appendix.

| UI member | TUI | RPC | Print and JSON |
| --- | --- | --- | --- |
| `select` | List choice, undefined on dismiss. | Request with title/options and optional timeout; returns response value. | Resolves undefined. |
| `confirm` | Yes/No choice; false on no or dismiss. | Request with title/message, optional timeout; returns confirmed or false. | Resolves false. |
| `input` | Text dialog with optional placeholder; undefined on dismiss. | Request with title/placeholder and optional timeout; returns value. | Resolves undefined. |
| `notify` | Show status, warning or error, default info. | Detached `notify` request with `message`, `notifyType`. | No-op. |
| `onTerminalInput` | Install raw input listener, can transform data for later processing or consume it; returns disposer. | Stub. | Returns no-op disposer. |
| `setStatus` | Keyed footer status, undefined deletes. | Detached `setStatus` with `statusKey` and optional `statusText`. | No-op. |
| `setWorkingMessage` | Update streaming status message; omitted restores default. | Stub. | No-op. |
| `setWorkingVisible` | Toggle built-in working row. | Stub. | No-op. |
| `setWorkingIndicator` | Replace spinner frames and interval. One frame is static, empty hides, omission resets. | Stub. | No-op. |
| `setHiddenThinkingLabel` | Change collapsed thinking label; omission restores default. | Stub. | No-op. |
| `setWidget` | Keyed strings or component factory; default above editor, optional below. Replace/clear and dispose old component. | Detached `setWidget` with key, lines and optional placement; factories ignored. | No-op. |
| `setFooter` | Replace or restore built-in footer. Factory gets git branch/statuses/provider count and subscribable branch changes via the read-only footer provider. | Stub. | No-op. |
| `setHeader` | Replace or restore built-in header. | Stub. | No-op. |
| `setTitle` | Set terminal title. | Detached `setTitle` with title. | No-op. |
| `custom` | Focused inline component or overlay from sync/async factory. Resolve on `done(result)`; remove and dispose on close. Overlay supports dynamic options, handle callback and optional blocked status. | Resolves undefined, factory skipped. | Resolves undefined, factory skipped. |
| `pasteToEditor` | Bracketed-paste handling, including paste collapsing and redraw. | Sends `set_editor_text` as fallback. | No-op. |
| `setEditorText` | Replace buffer and redraw. | Detached `set_editor_text` with text. | No-op. |
| `getEditorText` | Current expanded text when supported, otherwise editor text. | Empty string. | Empty string. |
| `editor` | Multiline dialog with optional prefill; returns text or undefined. | Request with title/prefill; resolves on matching `value` or cancellation. No dialog options parameter. | Resolves undefined. |
| `addAutocompleteProvider` | Wrap current provider; rebuild and compose registered factories in order. | Stub. | No-op. |
| `setEditorComponent` | Replace/restore editor factory; preserve text and standard callbacks, wiring supported app controls and autocomplete. | Stub. | No-op. |
| `getEditorComponent` | Return configured custom factory or undefined. | Undefined. | Undefined. |
| `theme` | Theme available for styling; the bound wrapper captures the getter value when spreading the mode UI object. | Same wrapper semantics. | Live module theme getter, subject to host initialization. |
| `getAllThemes` | List names with optional filesystem paths. | Empty array. | Empty array. |
| `getTheme` | Look up by name, no switch; undefined when unavailable. | Undefined. | Undefined. |
| `setTheme` | Switch by name or Theme instance; reports success/error. Successful name selection updates settings. | `{success:false,error:"Theme switching not supported in RPC mode"}`. | `{success:false,error:"UI not available"}`. |
| `getToolsExpanded` | Read tool output expansion. | False. | False. |
| `setToolsExpanded` | Set tool output expansion. | Stub. | No-op. |

TUI implementation: `src/modes/interactive/interactive-mode.ts:2501–2793, 2834–3198`; footer data `src/core/footer-data-provider.ts:387`. Dialogs stack in the editor slot. Select/confirm/input accept abort and timeout (TUI countdown); `blockedKind` defaults to question for select/input and permission for confirm, surfaced as TUI program status. RPC correlates UUIDs via `extension_ui_response`. Cancellation, timeout or abort returns the method's default and removes the pending request. RPC ignores `blockedKind`. Bound RPC `custom` goes through the prompt event wrapper even though its stub resolves immediately. Print/JSON use the bare no-op context and emit no prompt notifications for it (runner:577–625, `src/modes/rpc/rpc-mode.ts:95–155,233–275`).

## Tool definitions and execution

`registerTool<TParams,TDetails,TState>(definition)` takes a name, UI label, model description, TypeBox parameters, and async execute. Use `typebox` builders and `Static<TParams>`; `defineTool` is an identity helper preserving inference (types:605–721, loader:300–312). The appendix preserves every optional member. `prepareArguments` adapts raw arguments before validation. Parameters are validated before `tool_call`. `outputSchema` describes machine-readable `structuredContent`; the model sees `content`. `constrainedSampling` requests provider support for constrained arguments. `annotations` are author-supplied hints. `namespace` groups tools and `reachesTools` describes which other tools a call may need. `executionMode` can require sequential execution. See loop:525–532,715–774 and types:544–673.

`execute(toolCallId, params, signal, onUpdate, ctx)` returns `Promise<AgentToolResult<TDetails>>`. Result requires `content: (TextContent | ImageContent)[]` and `details: TDetails`, with optional `structuredContent: JsonValue`, `usage: Usage`, `isError: boolean` and `terminate: boolean`. The update callback accepts the same result shape for partials and returns void. Calls after settlement are ignored. Call-ID, args and partials surface through execution events. `ctx.executeTool` invokes the same pipeline with parent linkage, optional signal/update callback, and an outcome record even for ordinary tool failures. Lower-level wrappers outside a session can omit the context at runtime (types:393–421,676–694, `../agent/src/types.ts:424–463`, `src/core/extensions/wrapper.ts:17–28`, `src/core/tools/tool-definition-wrapper.ts:27–48`).

`renderCall(args, theme, context)` and `renderResult(result,{expanded,isPartial},theme,context)` return TUI components. The context gives args, execution flags, cwd, stable id, shared state, prior component for the current slot, invalidation and keybinding hints. Reuse prior components on updates when practical. `renderShell:"self"` opts into drawing the framing and applying configured output padding. Missing or throwing renderers use default presentation. In the current component the result renderer receives only content and details from the execution result (`src/modes/interactive/components/tool-execution.ts:299–345`). Tools complete and return results in headless modes without invoking these render callbacks (types:485–525,685–709, `src/modes/interactive/components/tool-execution.ts`).

`promptSnippet` contributes one line to Available tools, `promptGuidelines` contributes guideline bullets. An override needs its own metadata. `prepareLoadout` may change exposed descriptions and hide declarations for a request while retaining active state. Default exposure is `direct`. Active `direct` tools are both model-declared and callable. Active `model-only` tools are model-declared only. `codemode` and `deferred` tools remain callable when registered, with deferred tools omitted from normal listings. `hidden` tools are unreachable. This build's activation filter treats only direct/model-only as declarable, including explicit activation (session:1640–1709,3766–3774). `defaultActive:false` opts out of registration-time activation.

A same-name extension tool replaces the built-in definition and execution when selected. First extension wins cross-extension collisions. SDK custom tools take precedence over extension definitions for the same name, subject to allowed tools. Default tool selection, allowlist, and flags such as `--tools`, `--no-tools` and `--no-builtin-tools` affect activation. Preserve built-in-compatible result/details where using built-in presentation. Registries and loadout update on late registration (runner:641–651, session:3666–3774, `docs/extensions.md:2358–2388`).

## Discovery and runtime module resolution

- Default locations are `<cwd>/.pi/extensions/` when project trust permits, and `~/.pi/agent/extensions/` (agent directory can be overridden by `PI_CODING_AGENT_DIR`). Read user `settings.json` in the agent dir and trusted project `.pi/settings.json`; `extensions` handles paths and include/exclude overrides, `packages` handles package sources and per-resource filters. Settings-relative paths use the containing settings directory (`src/config.ts:606–635`, packages:1025–1088,2676–2778, `docs/packages.md:21–44,116–145`).
- Auto-discovery first looks for an entry in the extensions directory itself. Otherwise it scans direct `.ts`/`.js` files and one-level child directory entrypoints, consulting ignore rules and skipping dot entries and `node_modules`. For root and child directories, manifest `pi.extensions` entries take priority over `index.ts`, then `index.js`. Explicit local files and directories are supported. CLI `-e`/`--extension` repeats and can specify package source or `builtin:<name>`; `-ne`/`--no-extensions` still allows explicit `-e`. The resource loader merges enabled CLI paths ahead of configured resources and deduplicates resource paths. Configured ordering ranks project configured, project auto, user configured, user auto, package, built-in. Replaceable built-ins/inline factories may be omitted on tool/command/flag collision. SDK inline factories run through the same API (packages:250–268,629–703,1094–1107,2888, resources:150–180,617–626,766–840,1064–1076,1176–1197, `src/cli/args.ts:186–190`).
- Packages can be npm (optionally version/range), git (optionally ref) or local path. A package manifest's `pi` object can list `extensions`, `skills`, `prompts`, `themes`; without resource fields use conventional directories. Manifest entries and settings filters can use globs/overrides, with empty lists disabling that resource. `pi install` persists the source, `--local` chooses project settings, and CLI packages are temporary. Per-package `autoload: false` defaults its items off while allowing explicit selections. npm/git dependency installation is managed; local dependencies are supplied by the author. Host packages belong in peer dependencies (packages:2452–2504,2574–2588, `docs/packages.md:5–44,48–92,101–145`).
- Exported `discoverAndLoadExtensions(configuredPaths,cwd,agentDir?,eventBus?)` is the simpler standalone discovery helper, with project then global then explicit paths, no settings/package/trust orchestration and no sort in its own directory walk. Configured directories take manifest/index first, otherwise scan. CLI/SDK resource order above comes from a separate pipeline (loader:764–904).
- CLI trust resolution can load an initial set using untrusted settings, then reuse its factories' registrations/runtime for the final set. The loader imports and awaits factories serially, records per-file errors and continues. Jiti imports the canonicalized path with `{default:true}` and requires a callable factory. Per uncached entry it creates a jiti instance with `moduleCache:false`. The resource-loader path caches evaluated factories for the current cwd, runs them anew on new runtime initialization, and clears cache on resource reload or cwd change (loader:136–158,587–762, resources:541–568,720–755,799–840).

The following map applies to both the current `@earendil-works/` and legacy `@mariozechner/` scoped spellings. Built unbundled Node uses dist-path aliases. Bun binary, Node SEA and bundled Node use embedded module namespaces with `tryNative:false`. Source TypeScript uses those virtual namespaces plus root tsconfig path resolution. These are loader mappings. Native resolution of separately installed package copies can still differ (loader:44–132,595–609, `src/core/extensions/virtual-modules.ts:15–42`, `docs/packages.md:101–115`).

| Specifier suffix for either scope | Host target |
| --- | --- |
| `pi-coding-agent` | Coding-agent root entry. |
| `pi-agent-core` | Agent-core root entry. |
| `pi-tui` | Pi TUI root entry. |
| `pi-ai`, `pi-ai/compat` | Coding-agent extension view of pi-ai compat, including old global APIs plus TypeBox `Type`, type exports `Static`/`TSchema` and TypeBox-compatible `StringEnum` (`src/core/extensions/pi-ai-extension-view.ts:1–25`). |
| `pi-ai/models` | AI models entry. |
| `pi-ai/oauth` | AI OAuth entry. |
| `pi-ai/providers/all` | AI full providers entry. |

The unscoped specifiers `typebox`, `typebox/compile`, `typebox/value` and legacy `@sinclair/typebox`, `@sinclair/typebox/compile`, `@sinclair/typebox/value` map to the host's corresponding TypeBox entrypoints. The listed mappings let extensions share host API identities, registries, UI classes and schema builders and keep legacy imports working. Other imports retain normal dependency-resolution requirements.

## Signature appendix

The following signatures are extracted from `types.ts`. The `ExtensionAPI.on` overloads are enumerated with their line numbers and arguments in the event tables above. Type names refer to the corresponding public TypeScript types.

### `ExtensionAPI` (types:1646)

```ts
export interface ExtensionAPI {
  // types:1725
  registerTool<TParams extends TSchema = TSchema, TDetails = unknown, TState = any>(tool: ToolDefinition<TParams, TDetails, TState>): void;
  // types:1734
  registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void;
  // types:1737
  registerShortcut(shortcut: KeyId, options: {
      description?: string;
      handler: (ctx: ExtensionContext) => Promise<void> | void;
  }): void;
  // types:1746
  registerFlag(name: string, options: {
      description?: string;
      type: "boolean";
      default?: boolean;
  } | {
      description?: string;
      type: "string";
      default?: string;
  }): void;
  // types:1762
  getFlag(name: string): boolean | string | undefined;
  // types:1769
  registerMessageRenderer<T = unknown>(customType: string, renderer: MessageRenderer<T>): void;
  // types:1775
  registerMarkdownTransformer(transformer: MarkdownTransformer, options?: MarkdownTransformerOptions): void;
  // types:1778
  registerEntryRenderer<T = unknown>(customType: string, renderer: EntryRenderer<T>): void;
  // types:1781
  registerToolRenderer(resolver: ToolRendererResolver): void;
  // types:1788
  sendMessage<T = unknown>(message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">, options?: {
      triggerTurn?: boolean;
      deliverAs?: "steer" | "followUp" | "nextTurn";
  }): void;
  // types:1798
  sendUserMessage(content: string | (TextContent | ImageContent)[], options?: {
      deliverAs?: "steer" | "followUp";
      expandPromptTemplates?: boolean;
  }): void;
  // types:1804
  appendEntry<T = unknown>(customType: string, data?: T): void;
  // types:1811
  setSessionName(name: string): void;
  // types:1814
  getSessionName(): string | undefined;
  // types:1817
  setLabel(entryId: string, label: string | undefined): void;
  // types:1820
  exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
  // types:1823
  getActiveTools(): string[];
  // types:1826
  getAllTools(): ToolInfo[];
  // types:1829
  getSettings(): Settings;
  // types:1835
  setActiveTools(toolNames: string[]): void;
  // types:1838
  getCommands(): SlashCommandInfo[];
  // types:1848
  setModel(model: Model<any>): Promise<boolean>;
  // types:1851
  getThinkingLevel(): ThinkingLevel;
  // types:1857
  setThinkingLevel(level: ThinkingLevel): void;
  // types:1915
  registerProvider(provider: Provider): void;
  // types:1916
  registerProvider(name: string, config: ProviderConfig): void;
  // types:1931
  unregisterProvider(name: string): void;
  // types:1951
  registerMcpServer(name: string, config: McpServerConfig): void;
  // types:1954
  unregisterMcpServer(name: string): void;
  // types:1957
  getMcpServers(): RegisteredMcpServer[];
  // types:1968
  registerVirtualModel<TState = unknown>(model: ExtensionVirtualModel<TState>): void;
  // types:1971
  unregisterVirtualModel(provider: string, id: string): void;
  // types:1974
  events: EventBus;
}
```

### `ExtensionContext` (types:351)

```ts
export interface ExtensionContext {
  // types:353
  ui: ExtensionUIContext;
  // types:355
  mode: ExtensionMode;
  // types:357
  hasUI: boolean;
  // types:359
  cwd: string;
  // types:361
  sessionManager: ReadonlySessionManager;
  // types:363
  modelRegistry: ModelRegistry;
  // types:365
  model: Model<any> | undefined;
  // types:370
  scopedModels: readonly ScopedModel[];
  // types:372
  thinkingLevel?: ThinkingLevel;
  // types:374
  isIdle(): boolean;
  // types:376
  isProjectTrusted(): boolean;
  // types:378
  signal: AbortSignal | undefined;
  // types:380
  abort(): void;
  // types:382
  hasPendingMessages(): boolean;
  // types:384
  shutdown(): void;
  // types:386
  getContextUsage(): ContextUsage | undefined;
  // types:388
  compact(options?: CompactOptions): void;
  // types:390
  getSystemPrompt(): string;
}
```

### `ExtensionCommandContext` (types:427)

```ts
export interface ExtensionCommandContext extends ExtensionContext {
  // types:429
  getSystemPromptOptions(): BuildSystemPromptOptions;
  // types:432
  waitForIdle(): Promise<void>;
  // types:435
  newSession(options?: {
      parentSession?: string;
      setup?: (sessionManager: SessionManager) => Promise<void>;
      withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
  }): Promise<{
      cancelled: boolean;
  }>;
  // types:442
  fork(entryId: string, options?: {
      position?: "before" | "at";
      withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
  }): Promise<{
      cancelled: boolean;
  }>;
  // types:448
  navigateTree(targetId: string, options?: {
      summarize?: boolean;
      customInstructions?: string;
      replaceInstructions?: boolean;
      label?: string;
  }): Promise<{
      cancelled: boolean;
  }>;
  // types:454
  switchSession(sessionPath: string, options?: {
      withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
  }): Promise<{
      cancelled: boolean;
  }>;
  // types:460
  reload(): Promise<void>;
}
```

### `ReplacedSessionContext` (types:468)

```ts
export interface ReplacedSessionContext extends ExtensionCommandContext {
  // types:469
  sendMessage<T = unknown>(message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">, options?: {
      triggerTurn?: boolean;
      deliverAs?: "steer" | "followUp" | "nextTurn";
  }): Promise<void>;
  // types:474
  sendUserMessage(content: string | (TextContent | ImageContent)[], options?: {
      deliverAs?: "steer" | "followUp";
      expandPromptTemplates?: boolean;
  }): Promise<void>;
}
```

### `ExtensionToolContext` (types:409)

```ts
export interface ExtensionToolContext extends ExtensionContext {
  // types:411
  readonly tools: readonly AgentTool[];
  // types:420
  executeTool(name: string, args: unknown, options?: ExecuteToolOptions): Promise<AgentToolCallOutcome>;
}
```

### `ExtensionUIContext` (types:169)

```ts
export interface ExtensionUIContext {
  // types:171
  select(title: string, options: string[], opts?: ExtensionUIDialogOptions): Promise<string | undefined>;
  // types:174
  confirm(title: string, message: string, opts?: ExtensionUIDialogOptions): Promise<boolean>;
  // types:177
  input(title: string, placeholder?: string, opts?: ExtensionUIDialogOptions): Promise<string | undefined>;
  // types:180
  notify(message: string, type?: "info" | "warning" | "error"): void;
  // types:183
  onTerminalInput(handler: TerminalInputHandler): () => void;
  // types:186
  setStatus(key: string, text: string | undefined): void;
  // types:189
  setWorkingMessage(message?: string): void;
  // types:192
  setWorkingVisible(visible: boolean): void;
  // types:202
  setWorkingIndicator(options?: WorkingIndicatorOptions): void;
  // types:205
  setHiddenThinkingLabel(label?: string): void;
  // types:208
  setWidget(key: string, content: string[] | undefined, options?: ExtensionWidgetOptions): void;
  // types:209
  setWidget(key: string, content: ((tui: TUI, theme: Theme) => Component & {
      dispose?(): void;
  }) | undefined, options?: ExtensionWidgetOptions): void;
  // types:221
  setFooter(factory: ((tui: TUI, theme: Theme, footerData: ReadonlyFooterDataProvider) => Component & {
      dispose?(): void;
  }) | undefined): void;
  // types:228
  setHeader(factory: ((tui: TUI, theme: Theme) => Component & {
      dispose?(): void;
  }) | undefined): void;
  // types:231
  setTitle(title: string): void;
  // types:234
  custom<T>(factory: (tui: TUI, theme: Theme, keybindings: KeybindingsManager, done: (result: T) => void) => (Component & {
      dispose?(): void;
  }) | Promise<Component & {
      dispose?(): void;
  }>, options?: {
      overlay?: boolean;
      overlayOptions?: OverlayOptions | (() => OverlayOptions);
      onHandle?: (handle: OverlayHandle) => void;
      blocked?: {
          kind: NonNullable<ProgramStatus["kind"]>;
          message: string;
      };
  }): Promise<T>;
  // types:257
  pasteToEditor(text: string): void;
  // types:260
  setEditorText(text: string): void;
  // types:263
  getEditorText(): string;
  // types:266
  editor(title: string, prefill?: string): Promise<string | undefined>;
  // types:269
  addAutocompleteProvider(factory: AutocompleteProviderFactory): void;
  // types:304
  setEditorComponent(factory: EditorFactory | undefined): void;
  // types:307
  getEditorComponent(): EditorFactory | undefined;
  // types:310
  readonly theme: Theme;
  // types:313
  getAllThemes(): {
      name: string;
      path: string | undefined;
  }[];
  // types:316
  getTheme(name: string): Theme | undefined;
  // types:319
  setTheme(theme: string | Theme): {
      success: boolean;
      error?: string;
  };
  // types:322
  getToolsExpanded(): boolean;
  // types:325
  setToolsExpanded(expanded: boolean): void;
}
```

### `ExtensionUIDialogOptions` (types:116)

```ts
export interface ExtensionUIDialogOptions {
  // types:118
  signal?: AbortSignal;
  // types:120
  timeout?: number;
  // types:125
  blockedKind?: NonNullable<ProgramStatus["kind"]>;
}
```

### `WorkingIndicatorOptions` (types:141)

```ts
export interface WorkingIndicatorOptions {
  // types:143
  frames?: string[];
  // types:145
  intervalMs?: number;
}
```

### `ExtensionWidgetOptions` (types:132)

```ts
export interface ExtensionWidgetOptions {
  // types:134
  placement?: WidgetPlacement;
}
```

### `TerminalInputHandler` (types:138)

```ts
export type TerminalInputHandler = (data: string) => {
    consume?: boolean;
    data?: string;
} | undefined;
```

### `EditorFactory` (types:150)

```ts
export type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;
```

### `AutocompleteProviderFactory` (types:149)

```ts
export type AutocompleteProviderFactory = (current: AutocompleteProvider) => AutocompleteProvider;
```

### `CompactOptions` (types:340)

```ts
export interface CompactOptions {
  // types:341
  customInstructions?: string;
  // types:342
  onComplete?: (result: CompactionResult) => void;
  // types:343
  onError?: (error: Error) => void;
}
```

### `ContextUsage` (types:332)

```ts
export interface ContextUsage {
  // types:334
  tokens: number | null;
  // types:335
  contextWindow: number;
  // types:337
  percent: number | null;
}
```

### `ToolDefinition` (types:605)

```ts
export interface ToolDefinition<TParams extends TSchema = TSchema, TDetails = unknown, TState = any> {
  // types:607
  name: string;
  // types:609
  label: string;
  // types:611
  description: string;
  // types:613
  promptSnippet?: string;
  // types:615
  promptGuidelines?: string[];
  // types:617
  parameters: TParams;
  // types:619
  constrainedSampling?: false | ConstrainedSamplingConfig;
  // types:621
  renderShell?: "default" | "self";
  // types:624
  prepareArguments?: (args: unknown) => Static<TParams>;
  // types:630
  outputSchema?: TSchema;
  // types:635
  exposure?: ToolExposure;
  // types:638
  namespace?: ToolNamespace;
  // types:647
  reachesTools?: (input: Record<string, unknown>) => "all" | readonly string[];
  // types:650
  annotations?: ToolAnnotations;
  // types:657
  defaultActive?: boolean;
  // types:664
  prepareLoadout?: (loadout: ToolLoadout) => ToolLoadoutChanges | undefined;
  // types:673
  executionMode?: ToolExecutionMode;
  // types:676
  execute(toolCallId: string, params: Static<TParams>, signal: AbortSignal | undefined, onUpdate: AgentToolUpdateCallback<TDetails> | undefined, ctx: ExtensionToolContext): Promise<AgentToolResult<TDetails>>;
  // types:685
  renderCall?: (args: Static<TParams>, theme: Theme, context: ToolRenderContext<TState, Static<TParams>>) => Component;
  // types:688
  renderResult?: (result: AgentToolResult<TDetails>, options: ToolRenderResultOptions, theme: Theme, context: ToolRenderContext<TState, Static<TParams>>) => Component;
}
```

### `ToolRenderContext` (types:493)

```ts
export interface ToolRenderContext<TState = any, TArgs = any> extends KeybindingHints {
  // types:495
  args: TArgs;
  // types:497
  toolCallId: string;
  // types:499
  invalidate: () => void;
  // types:501
  lastComponent: Component | undefined;
  // types:503
  state: TState;
  // types:505
  cwd: string;
  // types:507
  executionStarted: boolean;
  // types:509
  argsComplete: boolean;
  // types:511
  isPartial: boolean;
  // types:513
  expanded: boolean;
  // types:515
  showImages: boolean;
  // types:517
  isError: boolean;
  // types:522
  durationMs: number | undefined;
  // types:524
  outputPad: number;
}
```

### `ToolRenderResultOptions` (types:485)

```ts
export interface ToolRenderResultOptions {
  // types:487
  expanded: boolean;
  // types:489
  isPartial: boolean;
}
```

### `ToolExposure` (types:542)

```ts
export type ToolExposure = "direct" | "model-only" | "codemode" | "deferred" | "hidden";
```

### `ToolAnnotations` (types:548)

```ts
export interface ToolAnnotations {
  // types:550
  readOnlyHint?: boolean;
  // types:552
  destructiveHint?: boolean;
  // types:554
  idempotentHint?: boolean;
  // types:556
  openWorldHint?: boolean;
}
```

### `ToolNamespace` (types:560)

```ts
export interface ToolNamespace {
  // types:562
  name: string;
  // types:567
  aliases?: readonly string[];
  // types:569
  description?: string;
  // types:574
  instructions?: string;
}
```

### `ToolLoadout` (types:578)

```ts
export interface ToolLoadout {
  // types:580
  readonly declared: readonly AgentTool[];
  // types:582
  readonly callable: readonly AgentTool[];
  // types:584
  readonly registered: readonly AgentTool[];
  // types:585
  getExposure(name: string): ToolExposure;
  // types:586
  getNamespace(name: string): ToolNamespace | undefined;
  // types:588
  getPromptGuidelines(name: string): readonly string[];
}
```

### `ToolLoadoutChanges` (types:592)

```ts
export interface ToolLoadoutChanges {
  // types:594
  descriptions?: Readonly<Record<string, string>>;
  // types:599
  hiddenDeclarations?: readonly string[];
}
```

### `ToolRendererResolver` (types:704)

```ts
export type ToolRendererResolver = (toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined;
```

### `RegisteredCommand` (types:1623)

```ts
export interface RegisteredCommand {
  // types:1624
  name: string;
  // types:1625
  sourceInfo: SourceInfo;
  // types:1626
  description?: string;
  // types:1627
  getArgumentCompletions?: (argumentPrefix: string) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
  // types:1628
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}
```

### `MessageRenderer` (types:1607)

```ts
export type MessageRenderer<T = unknown> = (message: CustomMessage<T>, options: MessageRenderOptions, theme: Theme) => Component | undefined;
```

### `EntryRenderer` (types:1613)

```ts
export type EntryRenderer<T = unknown> = (entry: CustomEntry<T>, options: EntryRenderOptions, theme: Theme) => Component | undefined;
```

### `MessageRenderOptions` (types:1564)

```ts
export interface MessageRenderOptions extends KeybindingHints {
  // types:1565
  expanded: boolean;
  // types:1567
  outputPad: number;
}
```

### `EntryRenderOptions` (types:1603)

```ts
export interface EntryRenderOptions extends KeybindingHints {
  // types:1604
  expanded: boolean;
}
```

### `MarkdownTransformer` (types:1590)

```ts
export type MarkdownTransformer = (markdown: string, context: MarkdownTransformContext) => string;
```

### `MarkdownTransformerOptions` (types:1592)

```ts
export interface MarkdownTransformerOptions {
  // types:1594
  messageTypes?: readonly MarkdownMessageType[];
}
```

### `MarkdownTransformContext` (types:1580)

```ts
export interface MarkdownTransformContext {
  // types:1581
  messageType: MarkdownMessageType;
  // types:1582
  isStreaming: boolean;
  // types:1583
  availableWidth: number;
  // types:1585
  messageId?: string;
  // types:1587
  timestamp?: string;
}
```

### `ProviderConfig` (types:1988)

```ts
export interface ProviderConfig {
  // types:1990
  name?: string;
  // types:1992
  baseUrl?: string;
  // types:1994
  apiKey?: string;
  // types:1996
  api?: Api;
  // types:2007
  streamSimple?: (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream;
  // types:2013
  images?: Partial<Record<ImageApi, ProviderImages>>;
  // types:2015
  classifiers?: Partial<Record<ClassifierApi, ProviderClassifier>>;
  // types:2017
  headers?: Record<string, string>;
  // types:2019
  authHeader?: boolean;
  // types:2021
  models?: ProviderModelConfig[];
  // types:2026
  refreshModels?(context: RefreshModelsContext): Promise<ProviderModelConfig[]>;
  // types:2028
  oauth?: {
      name: string;
      isSubscription?: boolean;
      usesCallbackServer?: boolean;
      login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials>;
      refreshToken(credentials: OAuthCredentials, signal: AbortSignal): Promise<OAuthCredentials>;
      getApiKey(credentials: OAuthCredentials): string;
      modifyModels?(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[];
  };
}
```

### `ProviderModelConfigBase` (types:2046)

```ts
interface ProviderModelConfigBase {
  // types:2048
  id: string;
  // types:2050
  name: string;
  // types:2052
  api?: string;
  // types:2054
  baseUrl?: string;
  // types:2056
  input: ("text" | "image")[];
  // types:2058
  inputLimits?: AnyModel["inputLimits"];
  // types:2060
  cost: AnyModel["cost"];
  // types:2062
  headers?: Record<string, string>;
}
```

### `ProviderChatModelConfig` (types:2066)

```ts
export interface ProviderChatModelConfig extends ProviderModelConfigBase {
  // types:2067
  type?: "chat";
  // types:2068
  api?: Api;
  // types:2070
  reasoning: boolean;
  // types:2072
  thinkingLevelMap?: Model<Api>["thinkingLevelMap"];
  // types:2074
  promptCache?: Model<Api>["promptCache"];
  // types:2076
  contextWindow: number;
  // types:2078
  maxTokens: number;
  // types:2079
  samplingParams?: Record<string, unknown>;
  // types:2081
  compat?: Model<Api>["compat"];
}
```

### `ProviderImageModelConfig` (types:2085)

```ts
export interface ProviderImageModelConfig extends ProviderModelConfigBase {
  // types:2086
  type: "image";
  // types:2087
  api?: ImageApi;
  // types:2088
  output: ("text" | "image")[];
}
```

### `ProviderClassifierModelConfig` (types:2092)

```ts
export interface ProviderClassifierModelConfig extends ProviderModelConfigBase {
  // types:2093
  type: "classifier";
  // types:2094
  api?: ClassifierApi;
  // types:2095
  contextWindow: number;
}
```

### `ProviderModelConfig` (types:2099)

```ts
export type ProviderModelConfig = ProviderChatModelConfig | ProviderImageModelConfig | ProviderClassifierModelConfig;
```

### `ExtensionVirtualModel` (types:1982)

```ts
export interface ExtensionVirtualModel<TState = unknown> extends Omit<VirtualModelDefinition<TState>, "route"> {
  // types:1984
  route(request: ModelRouteRequest<TState>, ctx: ExtensionContext): ModelRoute<TState> | Promise<ModelRoute<TState>>;
}
```

### `ToolInfo` (types:2179)

```ts
export type ToolInfo = Pick<ToolDefinition, "name" | "description" | "parameters" | "promptGuidelines" | "reachesTools"> & {
    exposure: ToolExposure;
    namespace?: ToolNamespace;
    annotations?: ToolAnnotations;
    sourceInfo: SourceInfo;
};
```

### `ExecuteToolOptions` (types:394)

```ts
export interface ExecuteToolOptions {
  // types:396
  signal?: AbortSignal;
  // types:398
  onUpdate?: AgentToolUpdateCallback;
}
```

### `ProjectTrustContext` (types:738)

```ts
export interface ProjectTrustContext {
  // types:739
  cwd: string;
  // types:740
  mode: ExtensionMode;
  // types:741
  hasUI: boolean;
  // types:742
  ui: Pick<ExtensionUIContext, "select" | "confirm" | "input" | "notify">;
}
```

## Mechanical example import inventory

Recursively visited 115 files, parsed 86 JS/TS files with the TypeScript 5.9.3 AST, and counted 436 imported bindings or whole-module loads. Counts are occurrences in source (one per import binding), independent of how many times its local alias is referenced. The imported name is shown before any local alias. Explicit type clauses, inline type specifiers and import types count as types. Unmarked imports, re-exports, literal dynamic imports and literal CommonJS loads count according to their syntax. Relative specifiers are grouped by literal spelling. Non-code assets and fenced documentation snippets contribute no imports. A whole-module load is shown as `*` and a side-effect import as `(side effect)`.

| Module specifier | Imported name | Type-only | Runtime |
| --- | --- | ---: | ---: |
| `./agents.ts` | `AgentConfig` | 1 | 0 |
| `./agents.ts` | `AgentScope` | 1 | 0 |
| `./agents.ts` | `discoverAgents` | 0 | 1 |
| `./doom-component.ts` | `DoomOverlayComponent` | 0 | 1 |
| `./doom-engine.ts` | `DoomEngine` | 1 | 1 |
| `./doom-keys.ts` | `DoomKeys` | 0 | 1 |
| `./doom-keys.ts` | `mapKeyToDoom` | 0 | 1 |
| `./index.ts` | `MODELS` | 0 | 1 |
| `./index.ts` | `streamGitLabDuo` | 0 | 1 |
| `./utils.ts` | `allStepsComplete` | 0 | 1 |
| `./utils.ts` | `extractTodoItems` | 0 | 1 |
| `./utils.ts` | `isSafeCommand` | 0 | 1 |
| `./utils.ts` | `markCompletedSteps` | 0 | 1 |
| `./utils.ts` | `TodoItem` | 1 | 0 |
| `./wad-finder.ts` | `ensureWadFile` | 0 | 1 |
| `@anthropic-ai/sdk` | `default` | 0 | 1 |
| `@anthropic-ai/sdk/resources/messages.js` | `ContentBlockParam` | 1 | 0 |
| `@anthropic-ai/sdk/resources/messages.js` | `MessageCreateParamsStreaming` | 1 | 0 |
| `@earendil-works/gondolin` | `RealFSProvider` | 0 | 1 |
| `@earendil-works/gondolin` | `VM` | 0 | 1 |
| `@earendil-works/pi-agent-core` | `AgentMessage` | 2 | 0 |
| `@earendil-works/pi-agent-core` | `AgentToolResult` | 1 | 0 |
| `@earendil-works/pi-agent-core` | `ThinkingLevel` | 1 | 0 |
| `@earendil-works/pi-ai` | `Api` | 2 | 0 |
| `@earendil-works/pi-ai` | `AssistantMessage` | 3 | 0 |
| `@earendil-works/pi-ai` | `AssistantMessageEventStream` | 1 | 0 |
| `@earendil-works/pi-ai` | `calculateCost` | 0 | 1 |
| `@earendil-works/pi-ai` | `collapseSystemMessages` | 0 | 1 |
| `@earendil-works/pi-ai` | `createAssistantMessageEventStream` | 0 | 1 |
| `@earendil-works/pi-ai` | `getCurrentSystemPrompt` | 0 | 1 |
| `@earendil-works/pi-ai` | `getCurrentTools` | 0 | 1 |
| `@earendil-works/pi-ai` | `ImageContent` | 1 | 0 |
| `@earendil-works/pi-ai` | `Message` | 4 | 0 |
| `@earendil-works/pi-ai` | `Model` | 2 | 0 |
| `@earendil-works/pi-ai` | `OAuthCredentials` | 1 | 0 |
| `@earendil-works/pi-ai` | `OAuthLoginCallbacks` | 1 | 0 |
| `@earendil-works/pi-ai` | `SimpleStreamOptions` | 1 | 0 |
| `@earendil-works/pi-ai` | `StopReason` | 1 | 0 |
| `@earendil-works/pi-ai` | `StringEnum` | 0 | 3 |
| `@earendil-works/pi-ai` | `TextContent` | 3 | 0 |
| `@earendil-works/pi-ai` | `ThinkingContent` | 1 | 0 |
| `@earendil-works/pi-ai` | `Tool` | 1 | 0 |
| `@earendil-works/pi-ai` | `ToolCallArgumentsStream` | 0 | 1 |
| `@earendil-works/pi-ai` | `ToolResultMessage` | 1 | 0 |
| `@earendil-works/pi-ai` | `TranscriptContext` | 1 | 0 |
| `@earendil-works/pi-ai` | `Type` | 0 | 1 |
| `@earendil-works/pi-ai` | `UserMessage` | 1 | 0 |
| `@earendil-works/pi-ai` | `uuidv7` | 0 | 3 |
| `@earendil-works/pi-ai/compat` | `anthropicMessagesApi` | 0 | 1 |
| `@earendil-works/pi-ai/compat` | `Api` | 2 | 0 |
| `@earendil-works/pi-ai/compat` | `AssistantMessageEventStream` | 1 | 0 |
| `@earendil-works/pi-ai/compat` | `Context` | 1 | 0 |
| `@earendil-works/pi-ai/compat` | `createAssistantMessageEventStream` | 0 | 1 |
| `@earendil-works/pi-ai/compat` | `Model` | 2 | 0 |
| `@earendil-works/pi-ai/compat` | `OAuthCredentials` | 1 | 0 |
| `@earendil-works/pi-ai/compat` | `OAuthLoginCallbacks` | 1 | 0 |
| `@earendil-works/pi-ai/compat` | `openAIResponsesApi` | 0 | 1 |
| `@earendil-works/pi-ai/compat` | `registerApiProvider` | 0 | 1 |
| `@earendil-works/pi-ai/compat` | `SimpleStreamOptions` | 1 | 0 |
| `@earendil-works/pi-ai/compat` | `streamSimple` | 0 | 1 |
| `@earendil-works/pi-ai/compat` | `ThinkingLevelMap` | 1 | 0 |
| `@earendil-works/pi-ai/compat` | `TranscriptContext` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `BashOperations` | 2 | 0 |
| `@earendil-works/pi-coding-agent` | `BashToolDetails` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `BorderedLoader` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `BuildSystemPromptOptions` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `CONFIG_DIR_NAME` | 0 | 4 |
| `@earendil-works/pi-coding-agent` | `convertToLlm` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `createBashTool` | 0 | 3 |
| `@earendil-works/pi-coding-agent` | `createBashToolDefinition` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `createEditTool` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `createEditToolDefinition` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `createFindTool` | 0 | 1 |
| `@earendil-works/pi-coding-agent` | `createFindToolDefinition` | 0 | 1 |
| `@earendil-works/pi-coding-agent` | `createGrepTool` | 0 | 1 |
| `@earendil-works/pi-coding-agent` | `createGrepToolDefinition` | 0 | 1 |
| `@earendil-works/pi-coding-agent` | `createLsTool` | 0 | 1 |
| `@earendil-works/pi-coding-agent` | `createLsToolDefinition` | 0 | 1 |
| `@earendil-works/pi-coding-agent` | `createReadTool` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `createReadToolDefinition` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `createWriteTool` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `createWriteToolDefinition` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `CustomEditor` | 0 | 3 |
| `@earendil-works/pi-coding-agent` | `DEFAULT_MAX_BYTES` | 0 | 3 |
| `@earendil-works/pi-coding-agent` | `DEFAULT_MAX_LINES` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `defineTool` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `DynamicBorder` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `EditOperations` | 2 | 0 |
| `@earendil-works/pi-coding-agent` | `EditToolDetails` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `ExtensionAPI` | 78 | 0 |
| `@earendil-works/pi-coding-agent` | `ExtensionCommandContext` | 3 | 0 |
| `@earendil-works/pi-coding-agent` | `ExtensionContext` | 14 | 0 |
| `@earendil-works/pi-coding-agent` | `FindOperations` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `formatReadLineRange` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `formatSize` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `getAgentDir` | 0 | 5 |
| `@earendil-works/pi-coding-agent` | `getMarkdownTheme` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `getSettingsListTheme` | 0 | 1 |
| `@earendil-works/pi-coding-agent` | `GrepToolDetails` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `GrepToolInput` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `JsonAgentSessionEvent` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `KeybindingsManager` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `LsOperations` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `ModelRoute` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `ModelRouteRequest` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `parseFrontmatter` | 0 | 1 |
| `@earendil-works/pi-coding-agent` | `ProjectTrustEventResult` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `ReadOperations` | 2 | 0 |
| `@earendil-works/pi-coding-agent` | `ReadToolDetails` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `serializeConversation` | 0 | 2 |
| `@earendil-works/pi-coding-agent` | `SessionBeforeSwitchEvent` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `SessionEntry` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `SessionMessageEntry` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `SlashCommandInfo` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `Theme` | 5 | 0 |
| `@earendil-works/pi-coding-agent` | `ToolExecutionMode` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `ToolInfo` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `truncateHead` | 0 | 3 |
| `@earendil-works/pi-coding-agent` | `truncateLine` | 0 | 1 |
| `@earendil-works/pi-coding-agent` | `TruncationResult` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `VERSION` | 0 | 1 |
| `@earendil-works/pi-coding-agent` | `withFileMutationQueue` | 0 | 3 |
| `@earendil-works/pi-coding-agent` | `WorkingIndicatorOptions` | 1 | 0 |
| `@earendil-works/pi-coding-agent` | `WriteOperations` | 2 | 0 |
| `@earendil-works/pi-tui` | `AutocompleteItem` | 1 | 0 |
| `@earendil-works/pi-tui` | `AutocompleteProvider` | 1 | 0 |
| `@earendil-works/pi-tui` | `AutocompleteSuggestions` | 1 | 0 |
| `@earendil-works/pi-tui` | `Box` | 0 | 3 |
| `@earendil-works/pi-tui` | `Component` | 4 | 0 |
| `@earendil-works/pi-tui` | `Container` | 0 | 4 |
| `@earendil-works/pi-tui` | `CURSOR_MARKER` | 0 | 1 |
| `@earendil-works/pi-tui` | `Editor` | 0 | 2 |
| `@earendil-works/pi-tui` | `EditorTheme` | 3 | 0 |
| `@earendil-works/pi-tui` | `Focusable` | 1 | 0 |
| `@earendil-works/pi-tui` | `fuzzyFilter` | 0 | 1 |
| `@earendil-works/pi-tui` | `Input` | 0 | 1 |
| `@earendil-works/pi-tui` | `isKeyRelease` | 0 | 2 |
| `@earendil-works/pi-tui` | `Key` | 0 | 6 |
| `@earendil-works/pi-tui` | `Markdown` | 0 | 2 |
| `@earendil-works/pi-tui` | `matchesKey` | 0 | 11 |
| `@earendil-works/pi-tui` | `OverlayAnchor` | 1 | 0 |
| `@earendil-works/pi-tui` | `OverlayHandle` | 1 | 0 |
| `@earendil-works/pi-tui` | `OverlayOptions` | 1 | 0 |
| `@earendil-works/pi-tui` | `parseKey` | 0 | 1 |
| `@earendil-works/pi-tui` | `renderFakeCursor` | 0 | 1 |
| `@earendil-works/pi-tui` | `SelectItem` | 1 | 0 |
| `@earendil-works/pi-tui` | `SelectList` | 0 | 1 |
| `@earendil-works/pi-tui` | `SettingItem` | 1 | 0 |
| `@earendil-works/pi-tui` | `SettingsList` | 0 | 1 |
| `@earendil-works/pi-tui` | `Spacer` | 0 | 1 |
| `@earendil-works/pi-tui` | `Text` | 0 | 14 |
| `@earendil-works/pi-tui` | `truncateToWidth` | 0 | 6 |
| `@earendil-works/pi-tui` | `TUI` | 3 | 0 |
| `@earendil-works/pi-tui` | `visibleWidth` | 0 | 10 |
| `@earendil-works/pi-tui` | `wrapTextWithAnsi` | 0 | 2 |
| `child_process` | `*` | 0 | 1 |
| `child_process` | `execFile` | 0 | 1 |
| `child_process` | `execSync` | 0 | 1 |
| `child_process` | `spawn` | 0 | 1 |
| `crypto` | `*` | 0 | 1 |
| `fs` | `*` | 0 | 1 |
| `fs` | `constants` | 0 | 1 |
| `fs` | `readFileSync` | 0 | 2 |
| `fs/promises` | `access` | 0 | 1 |
| `fs/promises` | `appendFile` | 0 | 1 |
| `fs/promises` | `readFile` | 0 | 1 |
| `ms` | `default` | 0 | 1 |
| `node:child_process` | `exec` | 0 | 1 |
| `node:child_process` | `spawn` | 0 | 2 |
| `node:child_process` | `spawnSync` | 0 | 1 |
| `node:fs` | `*` | 0 | 4 |
| `node:fs` | `appendFileSync` | 0 | 1 |
| `node:fs` | `createReadStream` | 0 | 1 |
| `node:fs` | `existsSync` | 0 | 3 |
| `node:fs` | `readFileSync` | 0 | 2 |
| `node:fs` | `writeFileSync` | 0 | 1 |
| `node:fs/promises` | `mkdtemp` | 0 | 1 |
| `node:fs/promises` | `writeFile` | 0 | 1 |
| `node:module` | `createRequire` | 0 | 1 |
| `node:os` | `*` | 0 | 1 |
| `node:path` | `*` | 0 | 3 |
| `node:path` | `default` | 0 | 2 |
| `node:path` | `dirname` | 0 | 3 |
| `node:path` | `join` | 0 | 6 |
| `node:path` | `resolve` | 0 | 1 |
| `node:readline` | `createInterface` | 0 | 1 |
| `node:url` | `fileURLToPath` | 0 | 3 |
| `node:util` | `promisify` | 0 | 1 |
| `node:zlib` | `gunzipSync` | 0 | 1 |
| `os` | `homedir` | 0 | 1 |
| `os` | `tmpdir` | 0 | 1 |
| `path` | `*` | 0 | 1 |
| `path` | `join` | 0 | 3 |
| `path` | `resolve` | 0 | 1 |
| `typebox` | `Type` | 0 | 12 |

## Runtime exports of the coding-agent root

All 157 value publicExports from `src/index.ts`, listed once. Example imports take precedence over documentation. Guide classification includes API discussion and snippets in `docs/extensions.md`. Exact-name candidates were checked for references to the export; for example, the `/compact` command and URLs containing the branch name `main` do not document those exports. The first relevant mention is cited where applicable.

### Imported as values by examples (33)

| Export | Definition | Guide mention |
| --- | --- | --- |
| `CONFIG_DIR_NAME` | `src/index.ts:7` | `docs/extensions.md:1183` |
| `getAgentDir` | `src/index.ts:8` | — |
| `VERSION` | `src/index.ts:13` | — |
| `serializeConversation` | `src/index.ts:49` | — |
| `defineTool` | `src/index.ts:207` | `docs/extensions.md:2316` |
| `convertToLlm` | `src/index.ts:225` | — |
| `createBashTool` | `src/index.ts:270` | `docs/extensions.md:2430` |
| `createEditTool` | `src/index.ts:273` | — |
| `createFindTool` | `src/index.ts:274` | — |
| `createGrepTool` | `src/index.ts:275` | — |
| `createLsTool` | `src/index.ts:276` | — |
| `createReadTool` | `src/index.ts:279` | `docs/extensions.md:2396` |
| `createWriteTool` | `src/index.ts:280` | — |
| `createBashToolDefinition` | `src/index.ts:348` | — |
| `createEditToolDefinition` | `src/index.ts:349` | — |
| `createFindToolDefinition` | `src/index.ts:350` | — |
| `createGrepToolDefinition` | `src/index.ts:351` | — |
| `createLsToolDefinition` | `src/index.ts:354` | — |
| `createReadToolDefinition` | `src/index.ts:356` | `docs/extensions.md:2419` |
| `createWriteToolDefinition` | `src/index.ts:357` | — |
| `DEFAULT_MAX_BYTES` | `src/index.ts:358` | `docs/extensions.md:2466` |
| `DEFAULT_MAX_LINES` | `src/index.ts:359` | `docs/extensions.md:2467` |
| `formatSize` | `src/index.ts:368` | `docs/extensions.md:2465` |
| `truncateHead` | `src/index.ts:390` | `docs/extensions.md:2462` |
| `truncateLine` | `src/index.ts:391` | `docs/extensions.md:2464` |
| `withFileMutationQueue` | `src/index.ts:396` | `docs/extensions.md:2192` |
| `formatReadLineRange` | `src/index.ts:398` | — |
| `BorderedLoader` | `src/index.ts:445` | — |
| `CustomEditor` | `src/index.ts:448` | `docs/extensions.md:3129` |
| `DynamicBorder` | `src/index.ts:451` | — |
| `getMarkdownTheme` | `src/index.ts:483` | — |
| `getSettingsListTheme` | `src/index.ts:485` | — |
| `parseFrontmatter` | `src/index.ts:497` | — |

### Documented in the extension guide (20)

| Export | Definition | Guide mention |
| --- | --- | --- |
| `AgentSession` | `src/index.ts:16` | `docs/extensions.md:977` |
| `ExtensionRunner` | `src/index.ts:209` | `docs/extensions.md:750` |
| `isBashToolResult` | `src/index.ts:210` | `docs/extensions.md:1055` |
| `isToolCallEventType` | `src/index.ts:217` | `docs/extensions.md:73` |
| `ModelRegistry` | `src/index.ts:226` | `docs/extensions.md:1982` |
| `ModelRuntime` | `src/index.ts:239` | `docs/extensions.md:1982` |
| `createAgentSession` | `src/index.ts:266` | `docs/extensions.md:1935` |
| `createPowerShellTool` | `src/index.ts:277` | `docs/extensions.md:2441` |
| `buildContextEntries` | `src/index.ts:285` | `docs/extensions.md:1205` |
| `buildSessionProjection` | `src/index.ts:287` | `docs/extensions.md:1205` |
| `SessionManager` | `src/index.ts:307` | `docs/extensions.md:471` |
| `createLocalBashOperations` | `src/index.ts:352` | `docs/extensions.md:1083` |
| `createLocalPowerShellOperations` | `src/index.ts:353` | `docs/extensions.md:2425` |
| `truncateTail` | `src/index.ts:392` | `docs/extensions.md:2463` |
| `keyHint` | `src/index.ts:456` | `docs/extensions.md:2555` |
| `keyText` | `src/index.ts:457` | `docs/extensions.md:2555` |
| `rawKeyHint` | `src/index.ts:462` | `docs/extensions.md:2623` |
| `getLanguageFromPath` | `src/index.ts:482` | `docs/extensions.md:3248` |
| `highlightCode` | `src/index.ts:486` | `docs/extensions.md:3248` |
| `Theme` | `src/index.ts:488` | `docs/extensions.md:3000` |

### Neither (104)

| Export | Definition | Guide mention |
| --- | --- | --- |
| `parseArgs` | `src/index.ts:3` | — |
| `getDocsPath` | `src/index.ts:9` | — |
| `getExamplesPath` | `src/index.ts:10` | — |
| `getPackageDir` | `src/index.ts:11` | — |
| `getReadmePath` | `src/index.ts:12` | — |
| `parseSkillBlock` | `src/index.ts:23` | — |
| `readStoredCredential` | `src/index.ts:26` | — |
| `calculateContextTokens` | `src/index.ts:35` | — |
| `collectEntriesForBranchSummary` | `src/index.ts:36` | — |
| `compact` | `src/index.ts:37` | — |
| `DEFAULT_COMPACTION_SETTINGS` | `src/index.ts:38` | — |
| `estimateTokens` | `src/index.ts:39` | — |
| `findCutPoint` | `src/index.ts:41` | — |
| `findTurnStartIndex` | `src/index.ts:42` | — |
| `generateBranchSummary` | `src/index.ts:44` | — |
| `generateSummary` | `src/index.ts:45` | — |
| `generateSummaryWithUsage` | `src/index.ts:46` | — |
| `getLastAssistantUsage` | `src/index.ts:47` | — |
| `prepareBranchEntries` | `src/index.ts:48` | — |
| `shouldCompact` | `src/index.ts:50` | — |
| `createEventBus` | `src/index.ts:52` | — |
| `createExtensionRuntime` | `src/index.ts:206` | — |
| `discoverAndLoadExtensions` | `src/index.ts:208` | — |
| `isEditToolResult` | `src/index.ts:211` | — |
| `isFindToolResult` | `src/index.ts:212` | — |
| `isGrepToolResult` | `src/index.ts:213` | — |
| `isLsToolResult` | `src/index.ts:214` | — |
| `isPowerShellToolResult` | `src/index.ts:215` | — |
| `isReadToolResult` | `src/index.ts:216` | — |
| `isWriteToolResult` | `src/index.ts:218` | — |
| `wrapRegisteredTool` | `src/index.ts:219` | — |
| `wrapRegisteredTools` | `src/index.ts:220` | — |
| `resolveCliModel` | `src/index.ts:231` | — |
| `resolveModelScopeWithDiagnostics` | `src/index.ts:232` | — |
| `CredentialSynchronizationError` | `src/index.ts:237` | — |
| `DefaultPackageManager` | `src/index.ts:251` | — |
| `DefaultResourceLoader` | `src/index.ts:253` | — |
| `loadProjectContextFiles` | `src/index.ts:253` | — |
| `AgentSessionRuntime` | `src/index.ts:256` | — |
| `createAgentSessionFromServices` | `src/index.ts:267` | — |
| `createAgentSessionRuntime` | `src/index.ts:268` | — |
| `createAgentSessionServices` | `src/index.ts:269` | — |
| `createCodingTools` | `src/index.ts:272` | — |
| `createReadOnlyTools` | `src/index.ts:278` | — |
| `buildSessionContext` | `src/index.ts:286` | — |
| `CURRENT_SESSION_VERSION` | `src/index.ts:291` | — |
| `getLatestCompactionEntry` | `src/index.ts:295` | — |
| `migrateSessionEntries` | `src/index.ts:297` | — |
| `parseSessionEntries` | `src/index.ts:300` | — |
| `sessionEntryToContextMessages` | `src/index.ts:311` | — |
| `SettingsManager` | `src/index.ts:324` | — |
| `formatSkillsForPrompt` | `src/index.ts:330` | — |
| `loadSkills` | `src/index.ts:333` | — |
| `loadSkillsFromDir` | `src/index.ts:334` | — |
| `createSyntheticSourceInfo` | `src/index.ts:338` | — |
| `generateDiffString` | `src/index.ts:339` | — |
| `generateUnifiedPatch` | `src/index.ts:339` | — |
| `createPowerShellToolDefinition` | `src/index.ts:355` | — |
| `hasTrustRequiringProjectResources` | `src/index.ts:400` | — |
| `ProjectTrustStore` | `src/index.ts:402` | — |
| `VIRTUAL_MODEL_STATE_ENTRY` | `src/index.ts:410` | — |
| `createCodemodeExtension` | `src/index.ts:415` | — |
| `createMcpExtension` | `src/index.ts:418` | — |
| `createToolSearchExtension` | `src/index.ts:419` | — |
| `main` | `src/index.ts:421` | — |
| `InteractiveMode` | `src/index.ts:424` | — |
| `RpcClient` | `src/index.ts:429` | — |
| `runPrintMode` | `src/index.ts:437` | — |
| `runRpcMode` | `src/index.ts:438` | — |
| `ArminComponent` | `src/index.ts:442` | — |
| `AssistantMessageComponent` | `src/index.ts:443` | — |
| `BashExecutionComponent` | `src/index.ts:444` | — |
| `BranchSummaryMessageComponent` | `src/index.ts:446` | — |
| `CompactionSummaryMessageComponent` | `src/index.ts:447` | — |
| `CustomMessageComponent` | `src/index.ts:450` | — |
| `ExtensionEditorComponent` | `src/index.ts:452` | — |
| `ExtensionInputComponent` | `src/index.ts:453` | — |
| `ExtensionSelectorComponent` | `src/index.ts:454` | — |
| `FooterComponent` | `src/index.ts:455` | — |
| `LoginDialogComponent` | `src/index.ts:458` | — |
| `ModelSelectorComponent` | `src/index.ts:459` | — |
| `OAuthSelectorComponent` | `src/index.ts:460` | — |
| `renderDiff` | `src/index.ts:463` | — |
| `SessionSelectorComponent` | `src/index.ts:464` | — |
| `SettingsSelectorComponent` | `src/index.ts:467` | — |
| `ShowImagesSelectorComponent` | `src/index.ts:468` | — |
| `SkillInvocationMessageComponent` | `src/index.ts:469` | — |
| `ThemeSelectorComponent` | `src/index.ts:470` | — |
| `ThinkingSelectorComponent` | `src/index.ts:471` | — |
| `ToolExecutionComponent` | `src/index.ts:472` | — |
| `TreeSelectorComponent` | `src/index.ts:474` | — |
| `truncateToVisualLines` | `src/index.ts:475` | — |
| `UserMessageComponent` | `src/index.ts:476` | — |
| `UserMessageSelectorComponent` | `src/index.ts:477` | — |
| `getSelectListTheme` | `src/index.ts:484` | — |
| `initTheme` | `src/index.ts:487` | — |
| `copyToClipboard` | `src/index.ts:496` | — |
| `stripFrontmatter` | `src/index.ts:497` | — |
| `convertToPng` | `src/index.ts:498` | — |
| `formatDimensionNote` | `src/index.ts:499` | — |
| `resizeImage` | `src/index.ts:499` | — |
| `detectSupportedImageMimeTypeFromFile` | `src/index.ts:500` | — |
| `getPowerShellConfig` | `src/index.ts:502` | — |
| `getShellConfig` | `src/index.ts:502` | — |
