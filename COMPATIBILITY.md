# Pi extension compatibility

The notagent-lite loader maps both `@earendil-works/pi-coding-agent` and
`@mariozechner/pi-coding-agent` to the notagent-lite package entry. Current and legacy
pi-ai, pi-agent-core, pi-tui and TypeBox specifiers use the host’s modules.
The [package table](#package-exports) covers all 158 runtime exports of
[@earendil-works/pi-coding-agent 1.12.0](https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/src/index.ts).
Of these, 26 are marked “same”, 80 are adapters and 52 are unavailable at the package root.
“Adapter” includes native implementations with a caller-visible difference.
TypeScript consumers use the notagent-lite declarations for host-specific types. The pi `questionnaire.ts`
example needs to handle an unavailable `custom<T>()` result before reading its fields.

## Pi 1.12.0 baseline

The five Pi libraries and the [patched TUI fork](packages/tui/PATCHES.md) track
[Pi 1.12.0](https://github.com/earendil-works/pi/releases/tag/v1.12.0). The historical
[extension audit](docs/audit/03-extension-surface.md) and example fixtures describe Pi 1.6.0.
The additional runtime export since that audit is `SHELL_COMMAND_ENV_VAR`.

In `models.json`, chat, image and classifier models can share an ID on one provider. Use
`modelOverrides`, `imageModelOverrides` and `classifierModelOverrides` respectively.
[Pi’s configuration examples](https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/docs/models.md#declare-decision-and-image-models)
show how to set the model type and API. Extension implementations take precedence over built-in
transports. Provider recommendations from `getDefaultModelId()` are considered after explicit,
restored, scoped and saved selections.

The editor supports `AutocompleteItem.trigger` for plain-path completion. The interactive
`@file` provider keeps its prefix because it requests attachment of the file contents.
Markdown links to existing files resolve against the session working directory. Turn on
**Show link URLs** in `/settings` to print targets beside clickable links.

## Providers

notagent-lite adds ClinePass (`cline-pass`) to the provider catalog of pi-ai 1.12.0. It uses the
OpenAI chat-completions API and authenticates with `CLINE_API_KEY` or a key saved through `/login`.
notagent-lite also adds Ollama (`ollama`), LM Studio (`lmstudio`) and a custom OpenAI-compatible server
(`custom`), ported from notagent. They use the chat-completions API, have no static catalog and list the models
their server reports (Ollama: `/api/tags`, `/api/ps`, `/api/show`; LM Studio: `/api/v0/models`; otherwise
`/v1/models`) with the reported context window or 32,768 tokens, no cost, and `low` to `high` effort for the two
runtimes. A local runtime that is not running offers no models; a remote custom address that does not answer is
an error. pi has a llama.cpp extension instead. Dynamic catalogs (these three and Radius) are refreshed at startup
for configured providers, with a 15-second limit and not with `--offline`, and for one provider after `/login`;
notagent-lite keeps no catalog cache on disk.
The built-in catalog keeps the existing filter for GPT versions before GPT-6. A fallback list
preserves the 81 provider, type and ID combinations removed between pi-ai 1.9.1 and 1.12.0.
A live entry of the same identity takes priority. Account permissions and provider availability
still apply. Claude 5.6 uses the provider’s strict tool capabilities and pi-ai’s retry handling.
The Google AI Ultra plan needs a [separately configured OAuth client](README.md#quick-start).

## Session transcripts

V3 session journals store pi-compatible `message` entries with role `system`, named `sections`,
`toolsAdded` and `toolsRemoved`. A null section removes its name. Compactions carry the consolidated
`systemMessage` snapshot in pi's checkpoint format. Older journals keep their original prefix and
receive their first declaration before the next pending input, at the current end of the transcript.
The provider adapter handles the resulting transcript without a leading system message. Legacy pi
entries with omitted or null system content are read as empty text.

As in Pi 1.12.0, the system prompt names the selected model in a `model` section before `date` and
`cwd`, also with a custom prompt: `You are powered by the model <name> (id: <id>, provider: <provider>).`
A model switch sends a patch of only this section. pi added it because Qwen4 35B A3B skipped
reasoning on about half of its agent turns when the prompt did not name the model.

notagent-lite names interactive sessions automatically. Pi requires manual naming.
Both write names in pi's `session_info` journal entry format.

Plain print emits the assistant response. JSON and RPC carry system messages in the normal message
lifecycle events, and RPC includes them in `get_messages`. The interactive transcript omits system
rows and the tree shows them under its all-entries filter.

## Terminal rendering

| Area | Compatibility |
| --- | --- |
| Regular-mode scrollback | notagent-lite uses Codex's terminal-specific row budget for a resumed session and for rebuilds, including debounced width and height changes. Rebuilds clear native scrollback and replay the recent tail. Pi's main-screen renderer replays its document without a row budget. The original notagent exposes its automatic cap, while notagent-lite also accepts `terminal.resizeReflowMaxRows` in settings, including zero for unlimited replay. |

## Package exports

| Export | Compatibility |
| --- | --- |
| `AgentSession` | not available (pi’s session service ownership, event contract, and replacement lifecycle differ from SessionRuntime) |
| `AgentSessionRuntime` | not available (pi’s SDK service and replacement contract is unavailable) |
| `ArminComponent` | not available (there is no equivalent public UI component) |
| `AssistantMessageComponent` | not available (assistant rows are rendered by notagent-lite’s transcript) |
| `BashExecutionComponent` | not available (shell rows are rendered by notagent-lite’s transcript) |
| `BorderedLoader` | adapter (difference: uses the active theme for hints and supports omitting the explicit theme) |
| `BranchSummaryMessageComponent` | not available (branch summaries are rendered by notagent-lite’s transcript) |
| `buildContextEntries` | adapter (difference: validates branch and checkpoint structure) |
| `buildSessionContext` | adapter (difference: uses notagent-lite’s validated branch projection) |
| `buildSessionProjection` | adapter (difference: uses notagent-lite’s validated branch projection and supports context folds) |
| `calculateContextTokens` | same |
| `collectEntriesForBranchSummary` | adapter (difference: uses notagent-lite’s branch traversal contract) |
| `compact` | adapter (difference: uses notagent-lite’s validated checkpoint requirement and failure diagnostics) |
| `CompactionSummaryMessageComponent` | not available (compaction summaries are rendered by notagent-lite’s transcript) |
| `CONFIG_DIR_NAME` | adapter (difference: .notagent-lite) |
| `convertToLlm` | adapter (difference: normalizes context using notagent-lite’s message projection rules) |
| `convertToPng` | not available (image conversion is internal to the tools module) |
| `copyToClipboard` | not available (the coding-agent clipboard helper and its platform fallbacks are unavailable; the TUI exposes its native clipboard API) |
| `createAgentSession` | not available (the pi SDK defaults and resource, tool, service, and session replacement options require a separate SDK layer) |
| `createAgentSessionFromServices` | not available (pi’s SDK session-services contract is unavailable) |
| `createAgentSessionRuntime` | not available (pi’s SDK replacement-host contract is unavailable) |
| `createAgentSessionServices` | not available (pi’s SDK session-services container is unavailable) |
| `createBashTool` | adapter (difference: backend is selected on first execute and descriptions become backend-specific when resolved) |
| `createBashToolDefinition` | adapter (difference: backend is selected on first execute and descriptions become backend-specific when resolved) |
| `createCodemodeExtension` | adapter (difference: notagent-lite's code mode factory with optional runtime settings) |
| `createCodingTools` | adapter (difference: standalone extension calls use PowerShell on Windows and bash elsewhere, session coding tools follow the startup selection below) |
| `createEditTool` | adapter (difference: uses atomic writes with notagent-lite’s edit and output handling) |
| `createEditToolDefinition` | adapter (difference: uses atomic writes with notagent-lite’s edit and output handling) |
| `createEventBus` | same |
| `createExtensionRuntime` | adapter (difference: returns the notagent-lite hosted runtime and its registration state) |
| `createFindTool` | adapter (difference: uses notagent-lite’s local filesystem walker by default) |
| `createFindToolDefinition` | adapter (difference: uses notagent-lite’s local filesystem walker by default) |
| `createGrepTool` | adapter (difference: probes for ripgrep on first execute and falls back to the JavaScript engine) |
| `createGrepToolDefinition` | adapter (difference: probes for ripgrep on first execute and falls back to the JavaScript engine) |
| `createLocalBashOperations` | adapter (difference: resolves a local shell on first execution and accepts an explicit backend) |
| `createLocalPowerShellOperations` | adapter (difference: resolves PowerShell on first execution and accepts an explicit backend) |
| `createLsTool` | adapter (difference: uses notagent-lite’s listing and truncation pipeline) |
| `createLsToolDefinition` | adapter (difference: uses notagent-lite’s listing and truncation pipeline) |
| `createMcpExtension` | adapter (difference: notagent-lite's MCP connector with host-owned processes and injected interface pieces) |
| `createPowerShellTool` | adapter (difference: backend is selected on first execute and descriptions become backend-specific when resolved) |
| `createPowerShellToolDefinition` | adapter (difference: backend is selected on first execute and descriptions become backend-specific when resolved) |
| `createReadOnlyTools` | adapter (difference: uses notagent-lite’s file tools and lazy grep discovery) |
| `createReadTool` | adapter (difference: supports notagent-lite’s paged reads, image handling and structured output) |
| `createReadToolDefinition` | adapter (difference: supports notagent-lite’s paged reads, image handling and structured output) |
| `createSyntheticSourceInfo` | same |
| `createToolSearchExtension` | adapter (difference: notagent-lite's tool search factory; activating a found tool is an explicit tool-set change) |
| `createWriteTool` | adapter (difference: uses atomic writes and notagent-lite’s structured output) |
| `createWriteToolDefinition` | adapter (difference: uses atomic writes and notagent-lite’s structured output) |
| `CredentialSynchronizationError` | not available (the model runtime reports credential synchronization diagnostics through its own contract) |
| `CURRENT_SESSION_VERSION` | same |
| `CustomEditor` | adapter (difference: uses notagent-lite’s prompt glyph, keybindings and editor presentation) |
| `CustomMessageComponent` | not available (custom messages are rendered by notagent-lite’s transcript) |
| `DEFAULT_COMPACTION_SETTINGS` | same |
| `DEFAULT_MAX_BYTES` | same |
| `DEFAULT_MAX_LINES` | same |
| `DefaultPackageManager` | not available (notagent-lite package management has different constructor inputs, operations and results) |
| `DefaultResourceLoader` | not available (notagent-lite resolves extensions and themes separately from its text resource loader) |
| `defineTool` | same |
| `detectSupportedImageMimeTypeFromFile` | not available (image metadata probing is internal to the tools module) |
| `discoverAndLoadExtensions` | adapter (difference: takes the notagent-lite discovery and loader options object and returns a hosted result) |
| `DynamicBorder` | adapter (difference: defaults to the active notagent-lite theme) |
| `estimateTokens` | adapter (difference: uses notagent-lite’s request token estimates) |
| `ExtensionEditorComponent` | not available (notagent-lite’s editor dialog takes a different host and options) |
| `ExtensionInputComponent` | not available (notagent-lite’s input dialog takes a different host and options) |
| `ExtensionRunner` | adapter (difference: notagent-lite’s constructor and host bindings are specific to its generation model) |
| `ExtensionSelectorComponent` | not available (notagent-lite’s selector dialog takes a different host and options) |
| `findCutPoint` | adapter (difference: uses notagent-lite’s retained turn and tool-call boundaries) |
| `findTurnStartIndex` | adapter (difference: uses the validated session projection) |
| `FooterComponent` | not available (notagent-lite’s footer uses a different state and rendering contract) |
| `formatDimensionNote` | not available (image note formatting is internal to the read tool) |
| `formatReadLineRange` | same |
| `formatSize` | same |
| `formatSkillsForPrompt` | adapter (difference: uses notagent-lite’s skill instructions and supports PowerShell) |
| `generateBranchSummary` | adapter (difference: uses notagent-lite’s summary streaming, cancellation and usage accounting) |
| `generateDiffString` | not available (the edit tool’s diff generator has no public tools-module entry) |
| `generateSummary` | adapter (difference: uses notagent-lite’s compaction streaming and error handling) |
| `generateSummaryWithUsage` | adapter (difference: returns notagent-lite’s summary usage and attempt details) |
| `generateUnifiedPatch` | not available (the edit tool’s patch generator has no public tools-module entry) |
| `getAgentDir` | adapter (difference: uses NOTAGENT_LITE_AGENT_DIR or ~/.notagent-lite/agent) |
| `getDocsPath` | adapter (difference: resolves notagent-lite’s docs directory in the repository and the installed package) |
| `getExamplesPath` | not available (the notagent-lite package has no examples directory) |
| `getLanguageFromPath` | same |
| `getLastAssistantUsage` | adapter (difference: uses notagent-lite’s token accounting to skip empty usage) |
| `getLatestCompactionEntry` | adapter (difference: returns the latest compaction from the supplied entries) |
| `getMarkdownTheme` | adapter (difference: uses notagent-lite’s active theme and syntax highlighting) |
| `getPackageDir` | adapter (difference: resolves the notagent-lite package root) |
| `getPowerShellConfig` | not available (shell selection and probing are asynchronous in notagent-lite) |
| `getReadmePath` | not available (the notagent-lite package entry does not export a README path helper) |
| `getSelectListTheme` | adapter (difference: uses notagent-lite’s active theme) |
| `getSettingsListTheme` | adapter (difference: uses notagent-lite’s active theme) |
| `getShellConfig` | not available (shell selection and probing are asynchronous in notagent-lite) |
| `hasTrustRequiringProjectResources` | not available (notagent-lite probes project paths asynchronously and does not export pi's synchronous function) |
| `highlightCode` | adapter (difference: uses the active notagent-lite theme and notagent-lite syntax highlighting) |
| `initTheme` | not available (the interactive host owns theme discovery and application; the synchronous theme-file loading and watcher API is absent) |
| `InteractiveMode` | not available (notagent-lite’s interactive app takes a SessionRuntime and has a different constructor and run contract) |
| `isBashToolResult` | same |
| `isEditToolResult` | same |
| `isFindToolResult` | same |
| `isGrepToolResult` | same |
| `isLsToolResult` | same |
| `isPowerShellToolResult` | same |
| `isReadToolResult` | same |
| `isToolCallEventType` | same |
| `isWriteToolResult` | same |
| `keyHint` | adapter (difference: uses active notagent-lite theme and TUI keybindings) |
| `keyText` | adapter (difference: uses notagent-lite’s current TUI keybindings) |
| `loadProjectContextFiles` | adapter (difference: asynchronous notagent-lite discovery applies project trust to the working directory and ancestor context files) |
| `loadSkills` | adapter (difference: returns a promise and uses notagent-lite’s resource discovery) |
| `loadSkillsFromDir` | adapter (difference: returns a promise) |
| `LoginDialogComponent` | not available (notagent-lite’s login dialog uses a different flow and component contract) |
| `main` | not available (the notagent-lite command uses a different CLI contract and has no public CLI module entry point) |
| `migrateSessionEntries` | not available (session migrations are owned by the journal decoder and are applied through parseSessionEntries or SessionManager) |
| `ModelRegistry` | adapter (difference: the notagent-lite registry uses its own model runtime, with asynchronous availability and auth operations) |
| `ModelRuntime` | adapter (difference: uses notagent-lite’s provider catalog and credential lifecycle) |
| `ModelSelectorComponent` | not available (notagent-lite’s model selector takes different options and callbacks) |
| `OAuthSelectorComponent` | not available (notagent-lite’s login selector takes different options and callbacks) |
| `parseArgs` | not available (notagent-lite has a different CLI and has no public CLI parser entry point) |
| `parseFrontmatter` | adapter (difference: normalizes BOM and line endings, and uses notagent-lite’s YAML parser) |
| `parseSessionEntries` | adapter (difference: validates journal structure and migrates decoded older entries) |
| `parseSkillBlock` | adapter (difference: uses notagent-lite’s skill markup parsing) |
| `prepareBranchEntries` | adapter (difference: uses notagent-lite’s validated summary suffix and evidence accounting) |
| `ProjectTrustStore` | not available (notagent-lite uses asynchronous trust operations through its settings and trust store) |
| `rawKeyHint` | adapter (difference: uses the active notagent-lite theme) |
| `readStoredCredential` | not available (notagent-lite reads and validates credentials through an asynchronous store) |
| `renderDiff` | adapter (difference: uses notagent-lite diff colors and uses the optional file path for syntax highlighting) |
| `resizeImage` | not available (image resizing is internal to the tools module) |
| `resolveCliModel` | adapter (difference: notagent-lite resolution returns a promise) |
| `resolveModelScopeWithDiagnostics` | adapter (difference: uses notagent-lite’s asynchronous available-model catalog) |
| `RpcClient` | adapter (difference: speaks notagent-lite’s RPC protocol) |
| `runPrintMode` | adapter (difference: takes a notagent-lite SessionRuntime and OneShotOptions) |
| `runRpcMode` | adapter (difference: takes a notagent-lite SessionRuntime and RpcModeOptions) |
| `serializeConversation` | adapter (difference: uses notagent-lite’s compaction evidence formatting) |
| `sessionEntryToContextMessages` | adapter (difference: uses notagent-lite’s journal-driven message projection) |
| `SessionManager` | adapter (difference: open, continueRecent, fork and journal writes are asynchronous. create and inMemory return synchronously) |
| `SessionSelectorComponent` | not available (notagent-lite’s session selector takes different options and callbacks) |
| `SettingsManager` | adapter (difference: uses notagent-lite settings, defaults, paths and asynchronous named loading and flushing) |
| `SettingsSelectorComponent` | not available (notagent-lite’s settings selector takes different options and callbacks) |
| `SHELL_COMMAND_ENV_VAR` | adapter (difference: names the host’s Windows Bash command variable `NOTAGENT_LITE_BASH_COMMAND`) |
| `shouldCompact` | adapter (difference: clamps the context threshold at zero) |
| `ShowImagesSelectorComponent` | not available (notagent-lite controls image display through settings) |
| `SkillInvocationMessageComponent` | not available (skill rows are rendered by notagent-lite’s transcript) |
| `stripFrontmatter` | adapter (difference: normalizes BOM and line endings, and uses notagent-lite’s YAML parser) |
| `Theme` | adapter (difference: uses notagent-lite’s resolved token constructor, palette and terminal color support) |
| `ThemeSelectorComponent` | not available (notagent-lite’s theme selector takes different options and callbacks) |
| `ThinkingSelectorComponent` | not available (notagent-lite’s thinking selector takes different options and callbacks) |
| `ToolExecutionComponent` | not available (tools are rendered by notagent-lite’s transcript and extension rendering hooks) |
| `TreeSelectorComponent` | not available (notagent-lite’s tree selector takes different options and callbacks) |
| `truncateHead` | same |
| `truncateLine` | same |
| `truncateTail` | same |
| `truncateToVisualLines` | adapter (difference: a zero line cap returns no lines, including in the default tail mode) |
| `UserMessageComponent` | not available (user messages are rendered by notagent-lite’s transcript) |
| `UserMessageSelectorComponent` | not available (notagent-lite’s user-message selector takes different options and callbacks) |
| `VERSION` | adapter (difference: reports the notagent-lite package version) |
| `VIRTUAL_MODEL_STATE_ENTRY` | not available (notagent-lite’s virtual model state uses the session runtime’s own persistence contract) |
| `withFileMutationQueue` | same |
| `wrapRegisteredTool` | same |
| `wrapRegisteredTools` | same |

`getEditorTheme()` is also available as a zero-argument helper. All four
component theme helpers use the dark built-in theme before interactive mode
sets the active theme. The Pi 1.12.0 package entry does not export its internal
`theme` proxy.

### Built-in tools

Tool factories return synchronously. Their `execute(toolCallId, params,
signal, onUpdate, ctx)` methods forward cancellation, progress and tool
context to the notagent-lite implementation. File tools use the supplied context’s
working directory when available. Shell and grep backend resolution is
cached per tool. Explicit backends and custom operations bypass discovery.
Grep uses the local filesystem even when its optional metadata operations
are overridden.

notagent-lite’s default tool renderers live in its interactive transcript. The tool
definitions from the entry supply execution and metadata. Extensions can
supply their own `renderCall` and `renderResult`, or use the
`registerToolRenderer` hooks.

## Extension API and events

A CLI flag can be read with `getFlag()` after `registerFlag()`. Reads during a factory or
`project_trust` are provisional. An extension loaded after the trust decision can take precedence
and change the default or the type used to parse an explicit CLI value. Read the flag in
`session_start` when initialization depends on the final CLI value or winning default.
Extension `exec(command, args, options)` spawns the executable directly with its argument list.
The binary’s print, JSON and RPC worker reserves stdout for mode output and sends JavaScript,
native descriptor 1, and inherited child stdout to stderr. The embedded output channel redirects
JavaScript console and stream writes. RPC implements the command subset exposed by its client
schema and returns an unsupported error for `export_html`.

| Members or events | notagent-lite behavior |
| --- | --- |
| `appendEntry`, `setLabel`, `setSessionName`, `setThinkingLevel` | Keep their void signatures. Writes are asynchronous and ordered. A read immediately after the call can still reflect the prior journal state. `session_info_changed` is emitted after the name change is committed. |
| `sendMessage` with `onlyIfIdle` | With `triggerTurn: true`, starts a run synchronously when idle and no input is queued or being admitted. An offer blocked by non-run activity waits for idle and is discarded if another run starts first. An optional `AbortSignal` in place of `true` cancels the offer. The message never enters the steering or follow-up queue. |
| `sendMessage` with `deliverAs: "beforeNextRequest"` | Appends a custom message to the current run before its next model request, if one takes place. The message is discarded when the run ends first. |
| Extension `agent_settled` | Adds the final `outcome` after retries. Settlement waits for queued input that starts another run. |
| `message_end` | The policy hook can replace the message before it is written, including system text, sections and tool fields. A replacement must keep the original role. A role change reports a diagnostic to the extension error listener. Session subscribers see the final message after the journal commit. A failed or cancelled commit closes an announced message with `uncommitted: true`, including in JSON and RPC. |
| `session_start`, `session_shutdown`, `newSession`, `switchSession`, `fork`, `reload` | notagent-lite prepares the proposed generation before retiring the outgoing generation. A staging failure leaves the old generation active. The new session_start runs after handover and outgoing shutdown. Bound actions and captured UI functions are guarded when their generation retires. A previously obtained `sessionManager` is the underlying journal object and follows that object’s lifetime. |
| Notification events such as `agent_start`, `agent_end`, `agent_settled`, and streaming updates | Delivery is detached from the run scheduler. Handlers of one emission run in extension order. Policy hooks such as `input`, `tool_call`, `message_end` and `session_before_*` are awaited. |
| `registerMcpServer`, `unregisterMcpServer`, `getMcpServers`, `mcp_servers_change` | The owner-scoped registry accepts configurations and reports changes. Connecting to servers or registering their tools requires an extension. |
| `cache_warming_decision` | The event type is accepted. It never fires because notagent-lite has no cache warmer. |
| `ui_prompt_start`, `ui_prompt_end` | Prompt notifications are emitted by bound UI contexts. The print and JSON no-op UI emits neither event. |
| Terminal title and `ctx.ui.setTitle` | The interactive title follows the footer's session name and workspace directory, with an activity indicator during runs. An extension can override the title. |
| Prompt history | Interactive Up/Down recall includes prompts saved across sessions in the agent directory, with the active session's prompts first. Use `history.persistence` to disable saving and loading. |
| Terminal desktop notifications | Interactive run completions and questions use terminal notifications independently of the extension's in-chat `ctx.ui.notify`. They default to unfocused terminals. |
| `ctx.ui.theme` and TUI theme helpers | Interactive mode supplies the selected notagent-lite theme. Print and JSON use a no-op UI. RPC uses wire requests for the supported UI operations. In print, JSON and RPC, `custom<T>()` skips the factory and resolves to `undefined`. |
| RPC `export_html` | Returns a correlated error stating that HTML export is unavailable. |
| RPC history and request IDs | Use `get_entries` with `since` and `limit`, or `get_messages` with `offset` and `limit`, to page through large histories. Overlapping requests require unique IDs. |
| `--export` | The CLI reports that export is unsupported. HTML export and session sharing are absent. |
| Package configuration and self-update | Edit package resource filters in `settings.json`. Use `notagent-lite update --extensions` for packages or `notagent-lite update --models` for model catalogs. |
| `auth print-bearer-token` | The CLI returns an error. Stored OAuth bearer tokens have no command-line export. |

Llama.cpp management, telemetry, self-update, and bug reporting are absent.

## Directory discovery

- notagent-lite’s global configuration and defaults are under `~/.notagent-lite/agent`, or
  `NOTAGENT_LITE_AGENT_DIR` when set. Project configuration is under `.notagent-lite/`.
- notagent-lite also reads skills and prompt templates from `~/.pi/agent/{skills,prompts}` and
  `.pi/{skills,prompts}`. Project discovery is subject to trust. These are read-only compatibility locations.
- Extensions are not read from pi's directories. An extension written for pi runs once it is copied to
  `~/.notagent-lite/agent/extensions` or `.notagent-lite/extensions`, passed with `-e`, or installed as a package.
- The CLI gates project settings, hooks, extensions, skills, prompts, themes, system-prompt files and
  packages. The resource loader discovers `.agents/skills` in the working directory and its ancestors
  for trusted projects. The user's `~/.agents/skills` is a user resource. When two skills or prompt
  templates share a name, the first one found wins and a collision diagnostic names both. The order is
  `.notagent-lite/`, `.pi/` and `.agents/skills` of the project (nearest ancestor first), then
  `~/.notagent-lite/agent`, `~/.pi/agent` and `~/.agents/skills`, then configured and extra paths. So a
  project skill always wins over a user skill, as the Agent Skills client guide asks. Automatic context discovery
  includes working directory and ancestor files for trusted projects and the user-level file in any
  project. `--no-context-files` disables automatic context discovery.
- Skills follow the [Agent Skills specification](https://agentskills.io/specification). Validation is
  lenient, as in the spec's client guide: a skill without a description is skipped; a name that breaks
  the naming rules or does not match its directory, a description over 1,024 characters and a
  `compatibility` over 500 characters give warnings, and the skill still loads. Frontmatter that YAML
  rejects only because a plain value contains `: ` is read with that value quoted, with a warning. Like
  pi, notagent-lite also accepts a described `.md` file outside a `SKILL.md` directory as a skill: at the
  top of a skills directory, and in `.agents/skills` only inside a subdirectory.
- The CLI checks invocation flags first. For projects with gated resources, user and CLI extensions
  receive `project_trust` before any saved decision or global `defaultProjectTrust` policy. Projects
  without gated resources use the closest saved decision or stay undecided. `/trust` saves a choice
  and reloads the session generation.
- Theme files come from notagent-lite theme locations, configured paths, packages, or
  extension discovery. The credential store also supports explicit import
  from `~/.pi/agent/auth.json`.

## Upstream examples

The upstream `gondolin` example imports `@earendil-works/gondolin`, an
external runtime dependency absent from this workspace. Its coding-agent
value imports are available. The `subagent` fixture loads and registers its
tool. Running that upstream tool also requires an external `pi` command.

## Code mode and tool search

The CLI loads `codemode`, `tool-search`, `mcp`, and `goal` as replaceable built-ins in interactive,
print, JSON, and RPC modes. Print, JSON, and RPC modes also load `problem-report`, which pi does not
have: its model-only `report_problem` tool lets the model report a problem with its task or
environment (a missing file, a credential that does not work, a tool that fails without an error) to
the operator of the unattended run. Each report goes to stderr and into the session journal as a
`problem-report` custom entry; the run continues. Re-registering `codemode`, `tool_search`, or `/mcp` replaces its
built-in. Registering `/goal`, `get_goal`, `create_goal`, or `update_goal` replaces the entire
goal extension. Use `"extensions": ["-builtin:goal"]` to exclude it.
Set `"extensions": ["-builtin:<name>"]` to exclude one. `--no-extensions` stops automatic loading,
and `-e builtin:<name>` explicitly selects a built-in. `--no-mcp` disables the built-in MCP session
connector. Embedded core sessions can supply their own extension factories.

Code mode and tool search register inactive. A generation selects their activation with its configured tools
and enabled MCP exposures. The code mode tool description is the same in every session and tells the
model to look up APIs with `api()` before first use. While code mode is active, every prompt lists the
tools scripts can call in a `codemode` system prompt section: the names of tools without a namespace,
and one line per namespace with its description, including the namespaces of deferred tools.
Declarations fill the section up to `codemode.inlineBudget` estimated tokens (default 0, so only names
and namespaces). A changed section is sent as a system prompt patch, as other sections are. Extensions can announce tools that are still loading
through `registerPendingNamespace(namespace, ready)` and inspect them with `getPendingNamespaces()`.
A script starts immediately. Calls and lookups targeting a pending namespace wait up to one minute,
subject to cancellation and the script deadline. General searches return the available catalog
immediately. A `searchTools` query matching an exact MCP server alias also waits for that server.
Tools arriving during a script go through the same nested-call policies as other tools.
`ToolDefinition.directCallError` lets an active tool explain how to reach a missing direct call.
Code mode handles its own readiness and returns an empty list from `reachesTools`.

In `codemode.mode: "only"`, direct tools remain callable by scripts while selected, and direct
model calls are rejected. The `codemode` section declares the active direct tools whatever the
budget. Deactivation changes script availability while preserving the published prefix; the
declaration of a deactivated direct tool stays hidden.

`tool_search` explicitly adds matching declarations to the next model request. That changes the
request's tool set and can require a new cache prefix. Search loads are journaled on the active
branch and restored for available tools while tool search is selected. A loaded declaration stays
stable through refreshes while selected. When the backing tool is unavailable or its input schema
changes, its direct call returns an error. Tools that arrive after startup registration require
explicit selection. Explicit tool-set changes or a new generation can change the published tool set.

Malformed code mode arguments are kept in the journal with their validation result. Provider
requests replay a schema-shaped argument object with the same call ID so an invalid call does
not prevent the next request. Code mode runs on the unchanged `@earendil-works/pi-codemode`
1.12.0 package. The worker limit uses `NOTAGENT_LITE_CODEMODE_MAX_WORKERS`, with
`PI_CODEMODE_MAX_WORKERS` accepted for compatibility.

## Session goals

The goal extension registers three model-only tools by default. They remain visible in
`codemode.mode: "only"` and follow explicit tool selections and exclusions. Goal state changes
keep the tool declarations stable. Interactive and RPC modes support automatic continuation.
[Goal specification](docs/spec/goal.md)

## Windows managed packages

New managed installations on Windows use shorter package directory names so Git and npm lifecycle
commands have room for nested paths. Existing package installations using full-length directory names
continue to resolve and can be removed normally.

## Windows session shells

- Windows sessions automatically select Git Bash from Git for Windows when `shellPath` is not
  set. The session tool list and the backend-aware `getDefaultToolNames` and `createCodingTools`
  factories put `bash` first among the shell tools and include `powershell` only when PowerShell
  resolves. The PowerShell description and prompt snippet reserve it for tasks bash cannot do on
  Windows. Explicit tool lists still apply.
- User `!` commands and RPC `bash` follow the primary session shell. Windows hooks use PowerShell
  in Git Bash sessions. Without Git Bash, Windows sessions default to PowerShell. An explicit
  `shellPath` uses a single backend.

## Background shell tasks

- The built-in session shell tool defaults to a 600-second foreground deadline and caps it at
  3,600 seconds. In interactive and RPC sessions, the command moves to the background at that
  deadline. Print and JSON stop the command at the deadline and omit background parameters.
- Interactive and RPC shell tools also accept `run_in_background`, `description` and
  `disable_timeout`. They offer `task_list`, `task_output` and `task_stop`. A detached shell
  call returns a task ID and a log path. Code mode receives those fields as structured output;
  completed foreground calls retain their existing result shape.
- Background completions use the existing custom-message and RPC event formats. Idle
  completions can start a turn. Sessions retire their owned shell tasks at handover or shutdown
  and replay only notices when restored. On POSIX, managed shell calls also clean up a surviving
  process group after the root exits with both pipes closed.
- The interactive footer counts running tasks. The `app.tasks.detach` binding defaults to
  Ctrl+B and is active when foreground shell tools can be detached.
- Standalone shell factories, extension-provided shell operations and user shell commands keep
  their existing timeout contract. Extension-provided operations remain foreground-only.

[Background shell task specification](docs/spec/background-tasks.md)

## MCP

MCP accepts pi’s `mcpServers` format. Files are applied in ascending precedence from
`~/.pi/agent/mcp.json`, trusted `.pi/mcp.json`, the notagent-lite agent directory’s
`mcp.json`, and trusted `.notagent-lite/mcp.json`. Project entries can override
`enabled`, `exposure` and `toolExposure` without declaring a new transport. Files take
precedence over session registrations from `registerMcpServer()`. Use the native files
for changes and `mcp-auth.json` in the notagent-lite agent directory for OAuth state.
When `/mcp` changes the exposure or enabled state of an entry inherited from pi, it
writes only the edited settings to the corresponding native override. The remaining
settings continue to follow pi’s configuration.

Direct declarations are sorted and fixed for the generation before its first provider request,
including a compaction or branch summary. Direct server readiness has a 10-second budget. The manager continues reporting live catalogue changes. Tools that
withdraw return an availability error if called through an existing declaration.
Code mode and tool search can discover newly connected indirect tools. The `mcp_servers` section lists configured servers once and stays stable as they connect.
Scripts can check connection status through code mode discovery. A tool whose input schema has parameter names providers reject (such as
`$vectorSearch`) is never declared: configured `direct`, it is moved to code mode, the startup report
names it and `mcp_servers` adds `codemode api()` to its server; `tool_search` does not load it. Remote initialization instructions stay out of the
system prompt and are available through `describeNamespace()` and tool search ranking.

The client uses pi-mcp 1.12.0. It supports stdio, Streamable HTTP and resource operations.
Stdio servers start through notagent-lite's own process layer. When the process exits without stopping
them, for example after an uncaught error, an exit handler ends their process trees (process groups on
POSIX, `taskkill /T` on Windows), so a server behind a wrapper such as `cmd /c x.bat` does not keep running.
The host owns stdio process trees, applies a 128-tool cap per server and limits tool
descriptions to 1,024 characters. OAuth sign-in is available as a user action in the
terminal. Explicit `cimd` uses pi’s documents for compatibility. Automatic registration
uses notagent-lite’s client identity and dynamic registration.
The per-server `timeout` is an absolute deadline for a call. Progress updates do not
reset it. Requests without credentials can follow redirects within the same origin.
Credential-bearing requests refuse redirects, including OAuth requests with a body.
Workspace roots are advertised only to stdio servers.
Audio, images over 1 MiB of base64, and inline-capable images after the fourth are
saved to files. Saved outputs are deleted when the session generation closes.
