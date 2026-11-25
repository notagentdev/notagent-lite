# notagent-lite architecture

notagent-lite (`notagent-lite`) is a minimal terminal coding agent. It is modelled on pi 1.6.0, written from scratch, and
organized around the findings in `docs/audit/`. It uses the following upstream components and contracts.

| Taken over | From | How |
| --- | --- | --- |
| Provider layer | pi | npm dependency `@earendil-works/pi-ai` 1.6.0, unchanged |
| Differential rendering | pi | `packages/tui`, a fork of `@earendil-works/pi-tui` 1.6.0 with the fixes in its `PATCHES.md` |
| Plugin interface | pi | `src/extensions/types.ts` exposes the supported pi subset and notagent-lite contracts described in `COMPATIBILITY.md` |
| Context folding, hook system, chat look | notagent | ported from the specifications in `docs/spec/` |

Message, tool and event types (`AgentMessage`, `AgentTool`, `AgentEvent`, `ThinkingLevel`, …) are imported
as types from `@earendil-works/pi-agent-core` 1.6.0, so that they are literally the types pi extensions are
written against. The run loop itself is our own.

## Names

- Binary `notagent-lite`. Global directory `~/.notagent-lite/agent` (override: `NOTAGENT_LITE_AGENT_DIR`). Project directory `.notagent-lite/`.
- `CONFIG_DIR_NAME` is `.notagent-lite`. Environment variables use the prefix `NOTAGENT_LITE_`.
- For compatibility, extensions, skills and prompt templates are also discovered in pi's directories
  (`~/.pi/agent/…`, `.pi/…`); notagent-lite never writes there.

## Modules

```
src/
  process/      owned child processes: spawn, tree termination, bounded drain
  fs/           filesystem primitives: atomic file replacement
  agent/        run loop and input queue. Pure: no file, terminal or process I/O.
  session/      journal (append-only JSONL tree), index, projection (the model's context), migration
  fold/         context folding: planning, projection step, the context_fold tool, reminders
  compaction/   compaction and branch summaries
  tools/        read, write, edit, bash, powershell, grep, find, ls; shell backends; output limits
  hooks/        shell-command lifecycle hooks
  config/       paths, settings, project trust, credentials
  models/       model runtime on pi-ai: providers, custom providers, model resolution, thinking levels
  resources/    system prompt, context files, skills, prompt templates
  packages/     pi packages: install, remove, list, update; manifest resolution
  extensions/   pi extension host: API types, discovery, loader, runner
  core/         SessionRuntime: the single owner of a session's lifecycle
  modes/        print, json, rpc, interactive
  ui/           chat components and theme of the interactive mode
  cli/          argument parsing and main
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
fold   compaction   resources   models   packages
agent   session   tools   hooks   config
process   fs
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
rebuild it. Core’s fold index also caches derived folded and unfolded projection arrays.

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

The bytes of a request's prefix must not change unless the user or the model asked for a change.

- The system prompt and the tool declarations are computed when a session starts (or on explicit reload /
  tool-set change) and then reused byte for byte. No clock time, no per-request data in them. Tools are
  declared in a fixed order: built-ins, then extension tools in registration order.
- The projection is deterministic: the same entries give the same bytes, across processes.
- Folding (`docs/spec/context-folding.md`) is the only mechanism that rewrites the middle of a context,
  and it obeys: oldest-first; a fold never changes anything before its start; reminders are never
  retroactively removed from the prefix (a reminder inside a folded range disappears with the range,
  nothing else is elided); **a fold is rejected when the unfolded tail it would leave behind is larger
  than what it folds**, because that tail is re-sent without cache; validation and append happen
  atomically under the session owner.
- Usage per request (input, cache read, cache write) is recorded and the cache hit rate is shown in the
  footer.

### D4 — Staged replacement (CORE-21, -22, EXT-02…-04)

New session, resume, fork and extension reload build the complete new runtime first, then switch, then
dispose of the old one. The outgoing shutdown dispatch marks the handover commit point. The runtime
bounds that dispatch, revokes old journal actions and drains accepted writes before closing the journal.
Bound extension actions, context accessors and captured UI functions carry generation checks.
The `sessionManager` accessor is guarded and returns the underlying journal object, whose methods
follow that object’s lifetime.

### D5 — One shell backend per session (TOOL-06…-10, -12)

A `ShellBackend` (bash, PowerShell 7, Windows PowerShell 5.1) is chosen once per session and used by the
model's shell tool, by the user's `!` commands, by RPC `bash` and by hook declarations. Extension `exec`
directly spawns an executable and argv.
Windows defaults to PowerShell; bash is opt-in there. The model-facing tool is named after the dialect
(`bash` or `powershell`). Script text never travels through the command line for PowerShell. Process
trees are owned (process group on POSIX, tree termination on Windows) and every wait has an absolute
deadline. stdout and stderr are decoded independently; output is spooled with back-pressure.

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

### D8 — Files are written atomically (TOOL-02, PROV-01, -07)

Settings, credentials, trust and every file the tools write are replaced via write-to-temp and rename in
the same directory. Cancellation is honoured up to the commit point; after it, the operation reports
success.

## Shared contracts

- **Entries** — `src/session/types.ts`: pi's session entry types, verbatim.
- **Extension API** — `src/extensions/types.ts`: pi's `ExtensionAPI`, contexts, events, `ToolDefinition`.
  Built-in tools are `ToolDefinition`s; their terminal rendering lives in `ui/`, not in `tools/`.
- **Hooks and extensions** see the same lifecycle points. Order at a blocking point: extension handlers
  first, then hooks; the first denial wins.
- **Tests** drive the model through pi-ai's faux provider; no test needs a network or a key.

## What is deliberately not in the core

MCP client, sub-agents, to-do lists, code mode, tool search, llama.cpp management, cache warming, HTML
export, session sharing. The extension API members that concern them are real registries (for example
`registerMcpServer`), so that an extension can supply the feature; the core does not.
