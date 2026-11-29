# A3 · Audit of Pi's extension host

Reference: coding-agent 1.6.0 in `packages/coding-agent/` of the [pi repository](https://github.com/earendil-works/pi) at commit `c11a73b`. Paths are relative to that directory. Findings are based on static control-flow inspection. The failure scenarios describe consequences of the cited code. Startup and rendering costs have no benchmark measurements here.

## Findings

### EXT-01 · Major · Staged MCP registration bypasses same-factory collision checks

**Evidence** — `src/core/extensions/loader.ts:261–274, 485–501, 560–568`, `src/core/mcp-servers.ts:238–246`, `../mcp/src/naming.ts:29–35`.

A factory stages two MCP server names that collapse to the same namespace, such as names differing only by a hyphen and an underscore. Each lookup sees the committed registry, so neither sees the other staged server. Commit inserts both without rechecking the invariant. The same pair registered after bind would reject the second registration. The connector therefore receives two registered servers for one namespace on startup.

**Notagent-lite** should validate against a private staged registry and commit the whole registration set atomically.

### EXT-02 · Major · Replaceable extension filtering leaves live state

**Evidence** — `src/core/resource-loader.ts:150–180, 766–795, 823–837`, `src/core/extensions/loader.ts:470–483, 530–569`, `src/core/extensions/runner.ts:475–509`.

A replaceable SDK extension registers a provider and subscribes to `pi.events` during its factory, then loses a command-name collision. The factory has already committed. Filtering removes its extension record but retains the shared runtime and event bus. Its queued provider registration can still reach the model registry and its bus callback can still run, even though its lifecycle handlers were removed.

**Notagent-lite** should scope all contributions to the owning extension and publish only those belonging to the final enabled set.

### EXT-03 · Major · Reload and replacement destroy the old runtime before the next runtime is ready

**Evidence** — `src/core/agent-session.ts:3831–3865`, `src/core/agent-session-runtime.ts:186–196, 223–241, 264–277`.

If resource reload rejects after shutdown and invalidation, session reload never reaches the runner rebuild. The session still points at the invalid runner and may have partially refreshed settings. Similarly, if runtime creation rejects during a switch, the runtime host still points at the disposed old session because assignment occurs only once the new runtime resolves.

**Notagent-lite** should stage replacement resources and runtime before committing the transition, and keep a functioning old session if preparation fails.

### EXT-04 · Major · Captured UI and replacement message methods outlive the guard

**Evidence** — `src/core/extensions/runner.ts:582–625, 735–746, 896–924`, `src/core/agent-session.ts:2475–2522, 4556–4564`, `src/modes/interactive/interactive-mode.ts:2834–2865`.

The runner guards the `ctx.ui` getter, but the returned UI object is callable independently. An extension that saved `const ui = ctx.ui` can later call `ui.setEditorText` through a timer after reload and overwrite the current interactive editor. The two added `ReplacedSessionContext` send methods also bypass the guard because they close directly over the session. After another replacement they can still call into the outgoing session.

**Notagent-lite** should make every session-bound capability check its owner generation when called and revoke old capabilities on teardown.

### EXT-05 · Minor · Fork accepts a result it never consumes

**Evidence** — `src/core/extensions/types.ts:1535–1538`, `src/core/agent-session-runtime.ts:169–183, 280–367`.

A handler returns `{skipConversationRestore:true}` and allows the fork. The runner forwards the object, but the runtime reduces it to `{cancelled:...}`. Fork continues along the usual conversation restoration path.

**Notagent-lite** should implement the declared result where it is supported or expose its lack of effect explicitly.

### EXT-06 · Major · Later pre-session results can erase unrelated earlier decisions

**Evidence** — `src/core/extensions/runner.ts:1099–1136`, `src/core/agent-session.ts:2964–3009, 3292–3313, 4199–4240`.

A tree hook returns a prepared summary, then another returns only a label. The latter object replaces the whole prior result, so the prepared summary is lost. A compaction hook returning `{cancel:false}` can likewise discard a previous hook's supplied compaction and send execution through the default summarizer.

**Notagent-lite** should define per-field reducers for composable changes and keep early cancellation explicit, while testing whichever legacy behavior is retained.

### EXT-07 · Major · Tool call errors bypass extension attribution and short-circuit policy listeners

**Evidence** — `src/core/extensions/runner.ts:1108–1136, 1261–1309`, `src/core/agent-session.ts:723–745`, `../agent/src/agent-loop.ts:734–778`.

If a pre-tool logging callback rejects, later callbacks for that call are skipped. The error becomes a failed tool result with the thrown text. Unlike the shell interceptor, this path emits no error with the failing extension identity. An otherwise unrelated logging extension can therefore block valid calls without a corresponding attributed extension diagnostic.

**Notagent-lite** should preserve explicit fail-closed preflight behavior and attach the failing extension identity to a diagnostic before converting the failure to a tool outcome.

### EXT-08 · Minor · Explicit null structured output is discarded

**Evidence** — `src/core/extensions/types.ts:1512–1517`, `src/core/extensions/runner.ts:1213–1225, 1252–1258`, `src/core/agent-session.ts:769–787`, `../agent/src/agent-loop.ts:886–899`.

A result handler returns `{structuredContent:null}`, which is a defined JSON value. Runner and session carry it forward. Core merges with `??`, then deletes the property because the session also provides a content array. A caller that needs to distinguish an explicit JSON null from absent structured output loses that information.

**Notagent-lite** should use a presence-aware update representation that preserves null and distinguishes it from clearing a field.

### EXT-09 · Major · Directly appended custom messages bypass extension message hooks

**Evidence** — `docs/extensions.md:752–758`, `src/core/agent-session.ts:1103–1108, 1212, 1403–1421, 2488–2537`.

An extension uses `pi.sendMessage` without triggering a turn while idle. The custom message is persisted and sent as start/end to mode or SDK listeners. The source path reaches only `_eventListeners`, bypassing the extension runner. The same applies to custom messages flushed after deferral. An extension finalizer expecting to observe or replace every custom message misses these entries.

**Notagent-lite** should route every message insertion through one lifecycle and finalization path, with explicit rules for reentrancy.

### EXT-10 · Minor · TUI theme getter is flattened at bind time

**Evidence** — `src/core/extensions/runner.ts:577–591`, `src/modes/interactive/interactive-mode.ts:2872–2889`, `src/modes/interactive/theme/theme-controller.ts:124–143`.

Spreading the mode UI into the prompt wrapper evaluates its `theme` getter once. After a successful theme switch, a subsequently obtained `ctx.ui.theme` can still return the theme captured at binding, while other render callbacks receive the new theme.

**Notagent-lite** should preserve live accessors when wrapping mode UI.

### EXT-11 · Minor · Factory/discovery precedence can differ from dispatch order

**Evidence** — `src/core/package-manager.ts:677–711, 2888`, `src/core/resource-loader.ts:541–568, 720–755, 799–837`, `src/core/extensions/loader.ts:353–358, 563–565, 719–735`, `src/core/extensions/runner.ts:665–675`, `src/core/agent-session-services.ts:90–117`.

The trust bootstrap initializes a user extension before a newly trusted higher-precedence project extension. A shared flag default set by the user extension survives into the final pass because the default map is first-write-wins. The final runner reorders extensions and resolves the declaration from the project extension first. Conflicting definitions can therefore expose a flag value from a different owner than runner metadata. CLI validation has a third rule because its declaration map uses last assignment. Within undifferentiated auto-discovery ranks, directory enumeration also supplies ordering without a name sort.

**Notagent-lite** should resolve precedence once, with a deterministic tie-breaker, and derive both defaults and dispatch registrations from that ordered result.

### EXT-12 · Minor · Startup repeats synchronous discovery and parsing

**Evidence** — `src/core/resource-loader.ts:501–538, 541–568, 720–724`, `src/core/package-manager.ts:633–705, 2455–2503`, `src/core/pi-manifest.ts:18–29`.

When project trust is decided during startup, global and CLI resources are resolved in both bootstrap and final passes. Synchronous directory traversal, stat probes and manifest reads block the JS thread in those passes. Later `resources_discover` contributions cause the resource loader to reprocess the accumulated paths for each affected category. Large or slow directories increase startup latency and impede responsiveness during reload.

**Notagent-lite** should cache discovery records within the transition, use bounded async filesystem work and update only categories and records that changed.

### EXT-13 · Minor · Loader pays per-entry import cost and uses a process-global cache slot

**Evidence** — `src/core/extensions/loader.ts:136–158, 579–617, 719–735, 746–762`, `src/core/resource-loader.ts:549–554`.

Each uncached entry allocates a jiti instance and imports with its module cache disabled. The startup loop awaits each import and factory before visiting the next. Same-cwd session creation can reuse evaluated factories, but switching cwd or reloading a loaded resource loader discards the shared cache, even when some extension sources did not change. With two independent SDK sessions loading from different directories, the second invalidates the first's cache generation. The first can still finish loading but cannot populate that generation.

**Notagent-lite** should cache compilation by source/dependency fingerprint and environment, reuse compatible resolver state and keep factory execution isolated per runtime generation.

### EXT-14 · Minor · Late tool registration rebuilds and rewraps the full registry

**Evidence** — `src/core/extensions/loader.ts:300–312`, `src/core/agent-session.ts:3593–3598, 3666–3763`, `src/core/extensions/wrapper.ts:17–28`.

After binding, each `registerTool` calls a full registry refresh. An extension registering a large batch one tool at a time repeatedly walks extension definitions, rebuilds prompt metadata maps, creates execution wrappers and updates active tools. For an increasing registry of N tools, this performs quadratic visits over the batch. Definitions, executable wrappers, prompt metadata, active names and restored/pending names are maintained through separate structures.

**Notagent-lite** should derive projections from a single versioned tool catalog and coalesce or incrementally apply late registration updates.

### EXT-15 · Minor · Render adapter drops valid tool result fields

**Evidence** — `src/core/extensions/types.ts:688–693`, `../agent/src/types.ts:424–445`, `src/modes/interactive/components/tool-execution.ts:317–335`.

A tool returns machine-readable output and usage, and its custom result renderer reads the typed `result.structuredContent` or `result.usage` field to display it. The TUI creates a new object containing only content and details, so the renderer sees undefined even if execution supplied both values.

**Notagent-lite** should pass the complete typed result through the rendering adapter.

## Unverified suspicions

- Jiti transform cache hit rate and repeated transpilation of shared helpers need measurement in source, dist alias and embedded modes. The code establishes repeated import/instance work on factory cache misses. It does not establish a fresh transpile on every import.
- The source documents per-transport provider hook coverage. The order and presence of those callbacks across every external provider and legacy extension stream implementation were outside the static audit.
- Listener timeout policy and timing under a large hook fan-out need workload measurements. Awaited hooks can delay callers, and per-emission ordering does not serialize detached emissions. The practical impact depends on real handlers and mode.

## Design rules for notagent-lite's extension host

- Preserve the public event payloads and mode-specific return behavior.
- Define one reducer and veto policy per event, including error and invalid-return handling.
- Make handler order deterministic, snapshot each dispatch and document where emissions can overlap.
- Apply registration batches atomically and track ownership for every contribution.
- Stage replacement and reload before invalidating the outgoing runtime.
- Check runtime generation at every session-bound capability, including captured UI functions.
- Route all message finalization through one lifecycle.
- Keep tool execution interception at the prepared-call boundary and attribute errors there.
- Preserve JSON null and explicit clears across tool result merges.
- Derive tool wrappers, prompt metadata and active/callable sets from one catalog.
- Cache compilation independently from factory activation and use scoped invalidation.
- Deduplicate filesystem work across trust passes while preserving resource precedence.
- Share host module identities across supported current and legacy import specifiers.
- Maintain compatibility fixtures for observable behavior and keep intentional bug fixes explicit.
