# notagent-lite architecture

notagent-lite (`notagent-lite`) is a minimal terminal coding agent. It is modelled on pi 1.6.0, written from scratch, and
organized around the findings in `docs/audit/`. It uses the following upstream components and contracts.

| Taken over | From | How |
| --- | --- | --- |
| Provider layer | pi | npm dependency `@earendil-works/pi-ai` 1.8.0, unchanged. It draws the page a browser shows after a sign-in itself and has no option for it; the program resolves that one module to `src/branding/sign-in-page.ts` through Node's module hook, registered in `src/cli.ts` before the provider layer loads |
| Differential rendering | pi | `packages/tui`, a fork of `@earendil-works/pi-tui` 1.6.0 with the fixes in its `PATCHES.md` |
| Plugin interface | pi | `src/extensions/types.ts` exposes the supported pi subset and notagent-lite contracts described in `COMPATIBILITY.md` |
| Context folding, hook system, chat look | notagent | ported from the specifications in `docs/spec/` |
| MCP client, code mode, tool search | pi | npm dependencies `@earendil-works/pi-mcp` and `@earendil-works/pi-codemode` 1.8.0, unchanged; pi's three built-in extensions are ported to our extension host as replaceable built-in extensions (`src/mcp`, `src/codemode`), with the rules of decision D9 |
| Session goals | Codex | Replaceable built-in extension in `src/goal` with journal-backed state, model tools and idle continuation |

Message, tool and event types (`AgentMessage`, `AgentTool`, `AgentEvent`, `ThinkingLevel`, …) are imported
as types from `@earendil-works/pi-agent-core` 1.6.0, so that they are literally the types pi extensions are
written against. The run loop itself is our own.

## Names

- Binary `notagent-lite`. Global directory `~/.notagent-lite/agent` (override: `NOTAGENT_LITE_AGENT_DIR`). Project directory `.notagent-lite/`.
- `CONFIG_DIR_NAME` is `.notagent-lite`. Environment variables use the prefix `NOTAGENT_LITE_`.
- For compatibility, skills and prompt templates are also discovered in pi's directories
  (`~/.pi/agent/…`, `.pi/…`); notagent-lite never writes there. Extensions load only from notagent-lite's own
  directories, `-e` and packages, so an extension installed for pi does not run in notagent-lite.

## Modules

```
src/
  process/      owned child processes: spawn, tree termination, bounded drain
  fs/           filesystem primitives: atomic file replacement
  prompt-cache/ minimum retained text for cache-preserving prompt and tool-result shortening
  branding/     notagent's mark where the provider layer draws its own: the page shown after a sign-in
  agent/        run loop and input queue. Pure: no file, terminal or process I/O.
  session/      journal (append-only JSONL tree), index, projection (the model's context), migration
  fold/         context folding: planning, projection step, the context_fold tool, reminders
  compaction/   compaction and branch summaries
  tools/        file and shell tools; shell task manager; output limits
  hooks/        lifecycle hooks: native format, and claude/ for the format of Claude Code
  config/       paths, settings, project trust, credentials
  models/       model runtime on pi-ai: providers, custom providers, model resolution, thinking levels
  resources/    system prompt, context files, skills, prompt templates
  packages/     pi packages: install, remove, list, update; manifest resolution
  mcp/          built-in MCP extension and subcommand on pi-mcp: config, connections, tools, resources, OAuth
  codemode/     built-in code mode and tool search extensions on pi-codemode: scripts that call tools
  goal/         built-in goal extension: branch state, run accounting, continuation and /goal
  extensions/   pi extension host: API types, discovery, loader, runner
  core/         SessionRuntime: the single owner of a session's lifecycle
  modes/        print, json, rpc, interactive
  ui/           chat components and theme of the interactive mode
  cli/          argument parsing, subcommands and composition of built-in extensions and session services
  compat/       adapters that give pi's signatures where ours differ (used only by index.ts)
  index.ts      the public package entry: what pi extensions import (see COMPATIBILITY.md)
  cli.ts        the bin entry
packages/tui/   fork of pi-tui
```

Layering — a module imports values only from modules on a lower line; `import type` is allowed anywhere:

```
cli
modes
ui
core
extensions
fold   compaction   resources   models   packages   mcp   codemode   goal   problem-report
agent   session   tools   hooks   config
process   fs   branding   prompt-cache
```

Every module exposes its API through `src/<module>/index.ts`; other modules import only from there.
`test/architecture.test.ts` reads the table above, checks relative imports and rejects unresolved dynamic imports outside the extension loader.
Type-only contracts shared between modules live in `src/<module>/types.ts`.

## The central decisions

Each decision names the audit findings it answers.

### D1 — The journal is the only transcript (CORE-06, -24, -29)

pi keeps the conversation twice: in the agent's memory and in the session file, reconciled by events. We
keep it once. `session/` owns an append-only journal of immutable entries (pi's v3 JSONL format, readable
by pi). The model's context is a **projection**: a pure, deterministic function of the entries on the
active branch (`session/projection`). The projection is cached and extended incrementally when a plain
message is appended; only structural entries (compaction, fold, unfold, context edit, leaf change)
rebuild it. The journal also owns the system prompt and tool declarations. The session projection
replays their state incrementally. Core caches the folded and unfolded projections and converts their
new suffixes to provider messages.

- An ordinary `message_end` follows the journal commit. If a previously announced message fails to commit, its closing event carries `uncommitted: true`.
- Entries handed out are deeply frozen; changing history takes an explicit new entry.
- Writes go through one ordered asynchronous writer; `append` resolves when the bytes are written.
  No synchronous file I/O after startup (CORE-26).
- Loading validates ids and parent links (no cycles, no unknown parents) before anything is replayed
  (CORE-18). Migration writes a new file and renames it into place; the original is never truncated
  (CORE-20).

### D2 — One owner per run (CORE-01…-09, -28)

`core/SessionRuntime` is a small explicit state machine: `idle → preflight → running → (retry-wait |
compacting) → settling → idle`. Every accepted prompt gets a run id and an `AbortController` at the moment
it is accepted, so abort and wait-for-idle cover preflight too. The run loop in `agent/` is a pure function
over a `RunHost` port (build request, commit message, claim queued input, tool policy hooks, emit); it has
no state of its own that outlives a run.

- Abort is checked before queued input is claimed, before anything is committed, and before a request is
  dispatched. An aborted run never consumes queued input.
- Every started tool call is finalized exactly once and the whole batch is joined before the run settles,
  whatever a progress listener does.
- The loop's event stream and result settle on every exit path.
- Queued input has stable ids and the states queued → reserved → committed | cancelled, in one queue
  (`agent/queue`). Clearing returns exactly what will not be sent.
- Observers (UI, extensions' notify events) are never on the awaited path of the scheduler. Awaited
  hooks are the documented policy points only. Per-delta events are delivered without awaiting.
- "Idle" is announced after settlement, outside the run's awaited section, so a listener may await it.

### D3 — Prompt-cache stability (the owner's requirement on the cache hit rate)

The recorded request prefix grows as the conversation advances. A provider can reuse the cached prefix
when its transport accepts the corresponding system and tool updates in place.

- The first request journals a system message with named prompt sections and tool declarations. Later
  differences append a system message with changed or removed sections and added or removed tools.
  Identical state appends nothing. The declaration order starts with built-ins followed by extensions in
  registration order. Replay preserves the recorded order and applies each delta at its position.
- Compaction consolidates the current state into its system snapshot. Forced prompts and hidden tool
  declarations are projected after the extension context handlers. Providers without in-place support
  collapse the relevant state when forming the request. The shipped catalog leaves the in-place
  compatibility flags unset. Token estimates count the replayed head and current declarations once
  for collapsing adapters and count the projected messages in order for in-place adapters.
- The projection is deterministic: the same entries give the same bytes, across processes.
- Folding (`docs/spec/context-folding.md`) starts with the oldest eligible range and preserves its
  prefix. User and system messages inside that range stay in order. A reminder inside the range leaves
  with the folded work. **A fold is rejected when the unfolded tail it would leave behind is larger
  than what it folds**, because that tail is re-sent without cache. The session owner validates and
  appends the fold atomically. A fold stores the list of the results it hides. When the model leaves a
  reminder unanswered, core folds on its own before the request, without a model call.
- Usage per request (input, cache read, cache write) is recorded and the cache hit rate is shown in the
  footer.

### D4 — Staged replacement (CORE-21, -22, EXT-02…-04)

New session, resume, fork and extension reload build the complete new runtime first, then switch, then
dispose of the old one. The outgoing shutdown dispatch marks the handover commit point. The runtime
bounds that dispatch, revokes old journal actions and drains accepted writes before closing the journal.
Bound extension actions, context accessors and captured UI functions carry generation checks.
The `sessionManager` accessor is guarded and returns the underlying journal object, whose methods
follow that object’s lifetime.

### D5 — Shell selection is fixed at startup (TOOL-06…-10, -12)

Without a `shellPath` setting, Windows sessions prefer Git Bash from Git for Windows when installed.
The model's primary shell tool, user `!` commands and RPC `bash` use Git Bash. The model also gets
`powershell` if PowerShell 7 or Windows PowerShell 5.1 resolves, for tasks bash cannot do on Windows.
Windows hooks keep using PowerShell. Windows sessions without Git Bash use PowerShell for all shell
entry points. An explicit `shellPath` selects a single backend. Other platforms default to bash.
The shell tool descriptions and schemas are fixed at startup. Extension `exec` directly spawns an
executable and argv. Script text never travels through the command line for PowerShell. Process trees
are owned (process group on POSIX, tree termination on Windows) and every wait has an absolute deadline.
stdout and stderr are decoded independently and output is spooled with back-pressure. On Windows,
tree termination needs a live root. If an independent descendant retains the output pipes after the
root has exited, the drain deadline reports a possible survivor. Windows PowerShell 5.1 can mark a
successful pipeline failed when it redirects native stderr. The runner treats that diagnostic-only
case as success when the native exit code is zero.

Interactive and RPC generations own one task manager in `tools/tasks` shared by both shell tools.
Each task retains its backend and output pipeline when a foreground call detaches. The runtime routes
terminal notices through its existing follow-up queue. Generation handover and disposal stop and join shell tasks before
closing the journal. A restored journal replays notices as custom messages.

### D6 — Machine output is a reserved channel (MODE-01…-08)

In the `notagent-lite` binary, print, JSON and RPC reserve stdout for mode output. The worker routes native
descriptor 1 writes and inherited child stdout to stderr. The output channel redirects JavaScript
console and stream writes, including when the mode is embedded. Frames are
validated before dispatch, sizes and concurrency are bounded, the exit status comes from one
terminal-outcome policy shared by all one-shot modes, and teardown drains output before exit.

### D7 — Viewport rendering and cached transcript rows (TUI-07, -08, -12)

One message/tool model keyed by id and revision. Components cache their lines by (revision, width,
theme). Finalized transcript rows are kept as immutable arrays; streaming re-parses only the open tail.
Model deltas are batched to the frame. An open top-level fence caches completed code lines and their
rows. Streaming highlights individual lines and the settled fence uses whole-block syntax highlighting.

The notagent-lite owner adopted Codex's scrollback replay for regular mode, superseding TUI-02 and
R4-03. Rebuilds render the transcript backward from its newest elements until they reach the row
budget. `terminal.resizeReflowMaxRows` overrides the detected default, and zero keeps every
transcript row. The truncated document starts with a dim notice and retains whole images. The first
loaded replay starts at the cursor. Subsequent document rebuilds clear the main screen and terminal
scrollback, including preceding shell output. Width and height changes use a trailing 75 ms debounce.
The fullscreen renderer owns a complete transcript document.

### D8 — Files are written atomically (TOOL-02, PROV-01, -07)

Settings, credentials, trust and every file the tools write are replaced via write-to-temp and rename in
the same directory. Cancellation is honoured up to the commit point; after it, the operation reports
success. On Windows, replacement retries briefly when an open reader blocks the rename. If the
reader is still open at the end of the retries, the save fails and the previous file stays intact.

### D9 — MCP, code mode and tool search are taken over from pi (audits 05 and 06)

Two MCP clients were audited with the same questions (`docs/audit/05-mcp-pi.md`,
`docs/audit/06-mcp-notagent.md`). pi's covers more of the protocol (streamable HTTP with resumption,
protocol versions up to 2025-11-25, complete OAuth, resources, progress, the common `mcpServers` file),
works in every mode and exists as a TypeScript library; notagent's rests on a Rust SDK that cannot be taken
along. pi's default way to offer MCP tools is code mode, so code mode and tool search come with it. The
libraries are used unchanged, as the provider layer is; pi's three built-in extensions (`codemode`,
`tool-search`, `mcp`) are ported to our extension host and stay replaceable built-in extensions, so a
user's `mcp.json` and a pi extension behave as in pi. These rules bind the port where pi's own behaviour
would break an earlier decision or repeat a defect the audit found:

1. **Processes.** A stdio server is spawned by `src/process` as one owned tree and the library gets its
   pipes; the library's own spawning is not used. Teardown is part of the generation's teardown (D4) and
   bounded. The child gets the parent environment without the model providers' credential variables, plus
   its configured `env`.
2. **Tool list (D3).** Configuration enables `codemode` and `tool_search` before the first request when
   an enabled server's exposure needs them. The runtime waits up to 10 s for the direct servers to settle
   and takes a sorted declaration snapshot. Late arrival, transport reconnect, tool withdrawal and
   `tools/list_changed` update the live catalogue while the published direct snapshot stays fixed. A call
   to a withdrawn tool returns an error. Explicit configuration or loadout changes, including `/mcp`,
   `/reload` and tools loaded through search, produce journaled deltas. Indirect tools can arrive at any
   time. The MCP prompt section uses configured server names and descriptions.
3. **Deadlines.** Every network step is bounded by the host, also the steps the library leaves open (the
   whole start of a server including the acknowledged initialization, OAuth discovery and refresh). No
   lock is held across I/O and nothing is done synchronously after startup.
4. **Catalogue changes** are applied in order: overlapping refreshes of one server are coalesced and
   published as one batch, and registering many tools does not rebuild the registry per tool.
5. **Files.** `mcp.json` in the agent directory and in `.notagent-lite/` (a trust-gated resource), pi's
   two files with lower precedence, servers registered by extensions. Configuration and credentials are
   written atomically under a lock (D8).
6. **Credentials.** A configured header or token is sent only to https or loopback. A login is started by
   the user (`/mcp`, `notagent-lite mcp login`), never by the model.

Defects of the unchanged libraries that the host cannot reach (request-scoped cancellation of a running
HTTP response, limits per operation instead of per message) are known limits, listed in audit 05; a fork
is the step to take if one of them matters in practice.

## Shared contracts

- **Entries** — `src/session/types.ts`: pi's session entry types, verbatim.
- **Extension API** — `src/extensions/types.ts`: pi's `ExtensionAPI`, contexts, events, `ToolDefinition`.
  Built-in tools are `ToolDefinition`s; their terminal rendering lives in `ui/`, not in `tools/`.
- **Hooks and extensions** see the same lifecycle points. Order at a blocking point: extension handlers
  first, then hooks in Claude Code format, then native hooks; the first denial wins. `hooks/claude/` reads the
  declarations, runs the handlers and merges their answers; `core/claude-hooks.ts` builds the input of each event and
  applies the answers to the run. See [hooks in Claude Code format](spec/claude-hooks.md).
- **Tests** drive the model through pi-ai's faux provider; no test needs a network or a key.

## What is deliberately not in the core

Sub-agents, to-do lists, llama.cpp management, cache warming, HTML
export, session sharing. The extension API members that concern them are real registries, so that an
extension can supply the feature; the core does not.
