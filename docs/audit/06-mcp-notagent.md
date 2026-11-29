# A6 — The MCP client of notagent

This audit covers the MCP client in [notagent](https://github.com/notagentdev/notagent) 0.1.81, workspace version pinned to `rmcp = 0.10.0` (`Cargo.toml:92–106`). Unless a path says otherwise, references are relative to `crates/notagent/`. References that start with `rmcp:` point to `~/.cargo/registry/src/index.crates.io-*/rmcp-0.10.0/`. The findings come from reading the source. "Verified" means the failing path was traced through the code. "Run" means it was executed. The four MCP integration test targets were run offline and pass (`cargo test --offline -p notagent --test mcp_client --test mcp_auth --test mcp_lend --test mcp_lend_session`: 30 + 10 + 1 + 1 passed). None of the defects below was reproduced by running it. Windows behaviour was assessed from the code only.

## 0. Map, and what is SDK versus notagent

| Part | File | Prod lines (total) | Job |
| --- | --- | --- | --- |
| Config, trust, templates | `src/core/mcp.rs` | 644 (1109) | `.mcp.json` schema, merge, header templates, trust store |
| Connection | `src/core/mcp/client.rs` | 484 (545) | spawn / HTTP connect, deadlines, cancellation, error taxonomy |
| Manager | `src/core/mcp/manager.rs` | 687 (1028) | per-server state machine, tool acceptance, name qualification |
| Call triage | `src/core/mcp/call.rs` | 129 (147) | retry-in-place / reconnect policy |
| Result conversion | `src/core/mcp/output.rs` | 184 (407) | content blocks → model content, truncation |
| OAuth + credential file | `src/core/mcp/auth.rs` | 625 (1105) | rmcp `CredentialStore`, loopback callback, status |
| Lend (server side) | `src/core/mcp/lend.rs` | 323 (403) | serves this agent's tools to another agent |
| Model-facing tool | `src/core/tools/mcp.rs` | 208 (307) | `ToolDefinition` per MCP tool |
| Login tool | `src/core/tools/mcp_auth.rs` | 187 (315) | synthetic `mcp__<server>__authenticate` |
| Rendering | `src/core/tools/mcp_render.rs` | 185 (373) | TUI call/result rows |
| Session wiring | `src/core/agent_session.rs:2296–2472`, `:1546–1600` | ~200 | load, trust decision, registry rebuild |
| UI | `src/modes/interactive/interactive_mode.rs:3883–4310` | ~430 | `/mcp` and its subcommands |

The client is about 3,650 production lines, plus about 1,800 lines of integration tests and the test server.

**What the SDK (rmcp) does, which a TypeScript port cannot take along:**
- JSON-RPC framing, request ids, and request/response correlation: `send_cancellable_request` (`client.rs:320–330`).
- The initialize handshake and protocol version negotiation. The client sends `ProtocolVersion::LATEST` = `2025-03-26` (`rmcp:src/model.rs:138–155`, via `ClientInfo { protocol_version: Default::default() }` at `client.rs:129–141`).
- The stdio transport: child spawn wrapper, line codec with **no maximum line length** (`rmcp:src/transport/async_rw.rs:157`, `max_length: usize::MAX`), and kill-on-drop of the **direct child only** (`rmcp:src/transport/child_process.rs:48–55`).
- The streamable HTTP client and the legacy SSE client, including the session-id header.
- The default answers to server requests and notifications. `ClientInfo` uses the default `ClientHandler` (`rmcp:src/handler/client.rs:179–183`): ping ok; `sampling/createMessage` → method-not-found; `roots/list` → empty list; elicitation → **automatically declined**; every notification (`tools/list_changed`, progress, logging, resource updates) → no-op.
- OAuth: metadata discovery (RFC 8414 well-known paths, RFC 9728 protected-resource metadata, the `WWW-Authenticate` header), dynamic client registration, PKCE S256, the CSRF state check, code exchange, refresh (`rmcp:src/transport/auth.rs:250–800`).
- The lend endpoint's server half: `StreamableHttpService` and `LocalSessionManager` (`lend.rs:150–168`).

**What notagent adds on top:** configuration and trust; all deadlines, which bypass the SDK's own timeout (`client.rs:312–330`); explicit `notifications/cancelled` on deadline expiry or turn abort (`client.rs:346–368`); the error taxonomy and retry policy (`client.rs:27–67`, `call.rs`); the stderr drain and failure tail (`client.rs:69–122, 215–243`); streamable-then-SSE fallback (`client.rs:246–284`); tool acceptance, caps and name qualification (`manager.rs:106–200, 628–686`); result conversion (`output.rs`); the credential file and loopback callback (`auth.rs`); the authenticate tool; `/mcp`; lend.

## 1. Protocol scope

**What it does**
- **Transports.** stdio (`client.rs:200–244`). For a `url` entry: streamable HTTP first, then legacy SSE as a fallback on any streamable failure (`client.rs:255–283`). The SSE fallback is skipped only when a token was presented and the error text reads as a 401 (`client.rs:267–269`). The transport is never chosen explicitly: `McpServerConfig` is `#[serde(untagged)]` and decides stdio versus HTTP by which keys are present (`mcp.rs:62–70`).
- **Protocol version.** `2025-03-26`, from the SDK.
- **Tools.**
  - `tools/list` with cursor pagination (`client.rs:382–417`). The whole loop is bounded by the startup deadline (`client.rs:375–380`).
  - `tools/call` (`client.rs:429–445`).
  - Annotations, `outputSchema`, `title`, `icons` and `_meta` are **discarded** at acceptance (`manager.rs:669–675` copies only name, description and input schema).
  - `structuredContent` is rendered as pretty JSON text in `<structured-result>` tags (`output.rs:106–115`).
  - `isError` maps to a tool error (`tools/mcp.rs:149–151`).
- **`tools/list_changed`**: ignored (SDK default no-op). The tool list is re-read only on reconnect, login, logout or reload.
- **Resources and prompts**: not used as features. Embedded resources and resource links inside tool results are converted (`output.rs:51–98`).
- **Sampling**: refused (SDK default, method-not-found).
- **Elicitation**: **silently declined** (SDK default). A server that asks the user a question receives `decline` and the user never sees the question.
- **Roots**: not advertised (`capabilities: Default::default()`, `client.rs:132`), but `roots/list` is answered with an empty list by the SDK default.
- **Logging and progress**: notifications are dropped. No `progressToken` is sent, so progress cannot extend a deadline.
- **Cancellation**: sent on deadline expiry and on turn abort, once on either path (`client.rs:338–368`). Tested (`tests/mcp_client.rs:516–596`).
- **Ping**: used as the liveness probe (`client.rs:447–451`).
- **Server `instructions`** from initialize: ignored (no reference in `src/core/mcp*`).

**Good**
- Cancellation is done properly: the request handle is taken apart, so the deadline and the abort share one path, and the server is told why (`client.rs:331–368`).
- Pagination is followed.
- A malformed tool list is reported as such rather than silently shortened (`client.rs:394–403`). The SDK parses all or nothing.

**Wrong or weak (by severity)**
1. **Elicitation is answered "decline" without the user seeing it.** This is SDK behaviour that notagent did not override, and no log line is written. A server whose tool depends on elicitation fails with a reason the model cannot explain.
2. **Server tool-list changes are invisible.** With no `list_changed` handler, a server that adds tools after the handshake (common for servers that load plugins lazily) never exposes them. A server that removes a tool leaves a declared tool that fails when called.
3. **Annotations are dropped**, so `readOnlyHint` and `destructiveHint` cannot inform permissions. Every MCP tool falls to the trailing ask (`src/core/permissions/policies.rs:236–240`), which is safe but noisy.
4. **The SSE fallback runs on every streamable failure, including DNS or TLS errors, and replaces the error.** In the no-token case the streamable error text is discarded and only the SSE error is returned (`client.rs:260–283`). A user with a typo in a streamable URL is shown an SSE error.
5. Structured content is appended to the text, which per the spec already carries a serialisation of it. Results are sent twice.

## 2. Configuration

**What it does**
- **Files.** Exactly two files, both named `.mcp.json`: `<cwd>/.mcp.json` (project) and `<agentDir>/.mcp.json` (user) (`mcp.rs:15–16, 502–508`). There is no walk up to the git root.
- **Merge.** Project before user, and the first entry wins a name collision (`mcp.rs:510–520`, `agent_session.rs:2318–2340`).
- **Format.** `{"mcpServers": {...}}` with `deny_unknown_fields` **at the top level only** (`mcp.rs:387–393`).
  - Stdio entries: `command`, `args`, `env`, `cwd`, `timeout`, `startupTimeout`, `disable`, `enabledTools`, `disabledTools` (`mcp.rs:154–217`).
  - HTTP entries: `url` (alias `serverUrl`), `headers`, `timeout`, `startupTimeout`, `disable`, the tool lists, and `oauth` as absent / `true` / `false` / an object (`mcp.rs:219–385`).
- **Interpolation.** Only `{{.env.NAME}}`, only in header values, against the login-shell environment (`mcp.rs:522–556`, `agent_session.rs:2349`). An unknown variable is left in place on purpose (`mcp.rs:523–526`).
- **Enabling and disabling.** `disable: true` (`mcp.rs:191–193`), plus the allow and deny lists, where the deny list wins (`manager.rs:643–651`).
- **Project trust.** A project file is honoured only when the trust store holds its path bound to the SHA-256 (first 8 bytes) of the parsed config (`mcp.rs:407–420, 567–619`). In interactive mode, a project file without a stored decision is auto-accepted when the project is trusted, and otherwise skipped without a prompt (`interactive_mode.rs:3888–3905`).
- **Editing.** `/mcp import [user] <json>` and `/mcp remove [user] <server>` rewrite one scope's file atomically (`mcp.rs:477–500`, `interactive_mode.rs:4146–4235`).

**Good**
- A config file that does not parse is an error, not an empty config (`mcp.rs:448–475`).
- Trust is bound to content, so editing a trusted file asks again (`mcp.rs:1015–1025`).
- Separate startup and call deadlines with a sensible fallback chain (`mcp.rs:137–151`).
- Allow and deny lists use the server's own tool names (`manager.rs:625–651`).

**Wrong or weak (by severity)**
1. **A common `mcp.json` is not read as it is.**
   - `${VAR}`, the syntax of Claude Code and of pi (`src/extensions/types.ts:2350` in notagent-lite), is not interpolated anywhere. A header `Bearer ${TOKEN}` goes out literally.
   - `env`, `args` and `command` are never interpolated.
   - **`"enabled": false` (pi's spelling) is silently ignored, so a server the file disables is started.** The server structs have no `deny_unknown_fields`, so unknown keys pass.
   - `"type": "sse"` / `"http"` / `"stdio"` is ignored. The transport is guessed.
   - Because of top-level `deny_unknown_fields`, a Claude Desktop config with other top-level keys fails as a whole and **no** server starts.
2. **The project trust decision outlives the project trust it was derived from.** Auto-accepting because the project is trusted calls `store.remember` and persists it (`agent_session.rs:2320–2324, 2341–2343`). If the user later revokes project trust, `allows()` still returns true (`mcp.rs:612–618`), so the project's commands keep running. Two trust sources exist (`settings.is_project_trusted` and `mcp-trust.json`) and drift apart.
3. **After `/mcp import` into the project file, the project's servers go dark until restart.** The reload passes `decide = |_| None` (`agent_session.rs:2449–2452`). The new hash has no decision, and no command accepts it. The status message says it "needs accepting again" (`interactive_mode.rs:4189–4194`), but nothing can accept it during the session.
4. **The trust store is written non-atomically** (`std::fs::write`, `mcp.rs:636–643`), unlike the config and credential files. The write error is discarded (`agent_session.rs:2343`). A failed save means the user is asked again, which is the safe direction, but the failure is invisible.
5. The hash covers the config, not what it runs. `command: "./tools/server.sh"` stays trusted while the script changes. Every client has this limit, but the file does not mention it.
6. The untrusted-project notice is shown only when **no** server at all is configured (`interactive_mode.rs:3908`). With a user file present, an ignored project file goes unmentioned.

## 3. Lifecycle

**What it does**
- **When servers connect.** Interactive mode only, once, in `InteractiveMode::run`, awaited before the first prompt (`interactive_mode.rs:1932`). `load_mcp_servers` → `take_discovery_from` → `ensure_all_connected`, which connects the servers **one after another** (`manager.rs:327–333`).
- **Where it runs.** `print`, `json` and `rpc` modes never load MCP: `load_mcp_servers` is called only from `interactive_mode.rs`.
- **Timeouts.** Startup (default 30 s) covers handshake + tool listing (`client.rs:173–185, 375–380`). Per-call deadline (default 300 s) is applied per request (`client.rs:353–356`).
- **Reconnect.**
  - No background reconnect and no backoff.
  - A `Failed` or `NeedsAuth` server stays that way until `/mcp reconnect` (`manager.rs:317–319`).
  - A call that hits a transport failure probes with ping and retries in place. If the transport is closed, it reconnects once and repeats (`call.rs:33–100`). The repeat is flagged as possibly duplicated (`tools/mcp.rs:134–139`).
- **Crash and hang.**
  - A dead child surfaces at the next call as `Closed`, which triggers a reconnect.
  - A hung call ends at the per-call deadline with a cancel notification.
  - `/mcp` pings each connected server before listing (`manager.rs:259–290`).
- **Shutdown.**
  - `shutdown()` closes each connection (`manager.rs:573–589`), called on session replacement and on dispose (`agent_session_runtime.rs:159, 444`).
  - `close()` cancels the rmcp service only when the `Arc` is unique, and otherwise relies on drop (`client.rs:453–461`).
  - The child is spawned with `kill_on_drop(true)` (`client.rs:208`).
- **Concurrency.** Calls to one server run concurrently on one connection (tested, `tests/mcp_client.rs:60–74`). The manager holds a `tokio::Mutex` per server and one for the map.
- **Sharing.** One `McpManager` per `AgentSession` (`agent_session.rs:518, 593`). Nothing is shared between sessions except the process-wide lend endpoint.

**Good**
- The stderr pipe is drained continuously, so a chatty server cannot block. Tested (`tests/mcp_client.rs:184–201`).
- The handshake has its own short deadline. Tested (`tests/mcp_client.rs:683–705`).
- Cancellation leaves no child behind. Tested (`tests/mcp_client.rs:571–596`).
- One failing server does not affect the others (`tests/mcp_client.rs:414–450`).

**Wrong or weak (by severity)**
1. **Startup blocks serially, and in one case without a bound.**
   - N servers that do not answer cost N × 30 s before the first prompt (`manager.rs:327–333`, `interactive_mode.rs:1932`).
   - Worse, `connect_locked` first calls `stored_token_for` → `stored_access_token`, which runs rmcp metadata discovery and a possible refresh over HTTP (`auth.rs:338–353`, `rmcp:src/transport/auth.rs:303–316`). This runs **outside** the startup timeout, which wraps only `establish` (`client.rs:175–179`, `manager.rs:368–370`). A slow or hung authorization server for one stored sign-in stalls startup without a deadline.
   - The in-code comment claims servers are not started at process start (`agent_session.rs:2297–2300`). The code does the opposite.
2. **MCP disappears after `/new`, `/resume` or `/fork`.** The replacement session is constructed with `McpManager::empty()` (`agent_session.rs:593`). The old manager is shut down (`agent_session_runtime.rs:159`). Nothing calls `load_mcp_servers` for the new session, whose only call site is `run()` (`interactive_mode.rs:1932`). The tools stay gone until `/mcp reload`. This was traced through the code, not run.
3. **Process trees are not owned.**
   - `kill_on_drop` and rmcp's `ChildWithCleanup` kill the direct child only (`rmcp:src/transport/child_process.rs:48–55`). No process group or job object is created.
   - `npx -y server`, `uvx`, and shell wrappers leave the real server running after shutdown.
   - No graceful step happens: notagent never calls rmcp's `graceful_shutdown`, so the child is cancelled or killed without first closing stdin and waiting.
   - **Windows:** `tokio::process::Command::new("npx")` does not resolve `npx.cmd`, so the most common stdio configuration fails to spawn on Windows. This was not run, but it is standard Rust `Command` behaviour.
4. **Locks are held across network waits.**
   - `connect_locked` runs under the per-server lock, so `/mcp`'s `entries()` waits for a connect in progress.
   - `probed_entries` pings each server **serially under its lock with the 300 s call deadline**: `is_alive` uses `request` → `self.timeout` (`client.rs:447–451`, `manager.rs:267–290`). Bare `/mcp` against one hung server takes up to 300 s.
   - `retry_in_place` probes with the same 300 s deadline (`call.rs:116`).
   - The footer avoids this with `try_entries` (`manager.rs:296–304`).
5. **Reconnect race.** Two concurrent calls that both see a dead transport both call `manager.reconnect` (`call.rs:87`). Each closes "the" connection and spawns a new one. The first fresh connection is discarded, and `close()` skips it because the other caller still holds the `Arc` (`manager.rs:344–348`, `client.rs:455–459`). An extra child lives until its last `Arc` drops.
6. The stderr drain stops at the first line that is not UTF-8 (`while let Ok(Some(line))`, `client.rs:225`). Its reader is then dropped and the pipe closes, so the server's next stderr write gets EPIPE or SIGPIPE. Some servers die from that.
7. The `Removed` state (`manager.rs:33–34, 414–428`, `call.rs:40–46`) is unreachable in production: `mark_removed` has no caller outside tests, because reload shuts everything down and rebuilds.

## 4. Tools as the model sees them

**What it does**
- **Naming.**
  - `mcp__<server>__<tool>`. Characters outside `[A-Za-z0-9_-]` collapse to `_`, and case is kept (`manager.rs:120–152`).
  - Names over 128 characters are cut and given an 8-hex SHA-256 suffix (`manager.rs:154–180`).
  - Server names containing `__`, or ones that sanitise to nothing, are dropped (`manager.rs:197–200, 216–219`).
  - Within one server, a duplicate after sanitisation is dropped (`manager.rs:658–663`).
  - Across servers and built-ins, the first claimant wins and the newcomer is dropped silently (`tools/mcp.rs:178–200`, `agent_session.rs:1546–1560`).
- **Descriptions** are truncated to 1024 characters. No other sanitising is done (`manager.rs:664–668, 680–686`).
- **Schemas** are passed through unchanged. A non-object schema becomes `{"type":"object","properties":{}}` (`tools/mcp.rs:35–41`). Constrained sampling is off (`tools/mcp.rs:67–69`).
- **Caps.** 128 tools per server (`manager.rs:13–15, 636–638`).
- **Exposure.** Always declared. There is no deferred or search mode. MCP tools are added to the active set regardless of the mode allowlist (`agent_session.rs:1575–1590`) and gated by the permission chain.
- **Results** (`output.rs:29–146`):
  - Text is joined.
  - Images become attachments when `accepts_images`.
  - Text resources are inlined with their URI.
  - Image blobs become attachments. Other blobs, and audio, become a notice naming the type and URI.
  - Links become `[name (mime): uri]`.
  - The whole text is cut with `truncate_tail` at the shared bash limits, and a notice is appended (`tools/mcp.rs:125–147`).
- **Errors.**
  - `isError` → `ToolExecutionError` carrying the text only (`tools/mcp.rs:149–151`).
  - Transport and timeout errors → `ToolExecutionError(error.to_string())`.
  - A removed server tells the model to stop calling it (`call.rs:40–46`).

**When the declared tool list changes during a session.** The registry is rebuilt by `refresh_tool_registry` after each of these:
- `/mcp reconnect` (`interactive_mode.rs:3984–3986`)
- `/mcp login` (`:4097–4099`)
- `/mcp logout` and `logout all` (`:4005–4021`)
- `/mcp reload`, `import` and `remove` (`agent_session.rs:2449–2453`)
- **a successful `mcp__<server>__authenticate` call by the model mid-turn** (`tools/mcp_auth.rs:166–168` → `agent_session.rs:2390–2396`, `2462–2466`)

Each rebuild re-reads `manager.tools` for every server, so:
- a server that failed at start and later comes back **adds** its tools;
- the authenticate tool is **replaced** by the real tools;
- a server marked dead by the `/mcp` probe (`manager.rs:278–285` clears its tools) **loses** its tools at the next rebuild for any other reason.

Every one of these changes the tool block and so invalidates the prompt cache from the tools onward. The automatic reconnect inside a call (`call.rs:87`) re-lists tools on the manager but does **not** rebuild the registry. Declared tools then refer to a possibly different list, which works because routing goes through the bound `McpToolInfo` (`tools/mcp.rs:119`). The reverse case, a tool the server dropped, fails at call time.

**Good**
- The alphabet-safe names are well reasoned: one bad name would fail the whole request (`manager.rs:106–112`).
- Tools route by the bound server and wire name, never by parsing the qualified name.
- Built-ins cannot be displaced (`tools/mcp.rs:225–239`).
- Dropped content is named instead of vanishing (`output.rs:117–130`).
- The caps exist.

**Wrong or weak (by severity)**
1. **The tool list is not stable for a session.** It changes at the points listed above, and the model-driven authenticate path changes it inside a turn. For D3 this is the central incompatibility.
2. **Image delivery depends on the wrong setting.** `accepts_images` is fed from `settings.images.auto_resize` (`agent_session.rs:1511, 1557`, `settings_manager.rs:1659–1664`), not from the model's image input. On a text-only model with default settings, MCP images are sent as attachments. With `autoResize: false`, they are refused even on an image model.
3. **Truncation keeps the tail.** The start of the answer, usually the important part, is lost, and `<structured-result>` JSON can be cut mid-document (`output.rs:132`). Unlike bash, the full output is not saved anywhere.
4. **Images are unbounded** in count and size. Each blob is copied in whole (`output.rs:41–46, 68–73`). The whole result is buffered first, because the rmcp line codec has no maximum.
5. A non-object `arguments` value from the model is silently replaced by `{}` instead of being refused (`tools/mcp.rs:110–113`).
6. Collisions drop tools silently, both across servers (`tools/mcp.rs:186–188`) and from the cap (`manager.rs:636–638`). Neither the user nor the model is told.
7. `split_qualified_name` (`manager.rs:186–190`) is wrong for sanitised or shortened names. It is used only by tests: dead and misleading.

## 5. Authentication

**What it does**
- **Static headers** (with `{{.env.X}}`) go on a reqwest client's default headers for both transports (`client.rs:286–299`).
- **OAuth.**
  - Auto-detect means trying without a token. An error whose text reads as unauthorized sets `NeedsAuth` (`manager.rs:372–379, 607–610`).
  - The login runs from `/mcp login` or from the synthetic tool (`manager.rs:436–467`).
  - `authorize` (`auth.rs:431–496`) binds a loopback listener (port 0, or the port of a configured `redirectUri`) and calls rmcp `OAuthState::new(server_url, None)` and `start_authorization(scopes, redirect, "Notagent")`. rmcp does discovery, DCR and PKCE.
  - The URL is announced before the browser opens, and the flow waits up to 300 s for one callback.
  - `handle_callback` checks the state and exchanges the code (rmcp).
- **Token storage.** `<agentDir>/mcp-credentials.json`, keyed by exact server URL. Read-modify-write runs under an inter-process lock and an atomic 0600 write (`auth.rs:95–135`). An existing refresh token is kept when a refresh returns none (`auth.rs:260–270`).
- **Refresh.** Only at connect: `stored_access_token` → rmcp `get_access_token` (`auth.rs:338–353`). The token is then fixed on the connection as a static `Authorization` header (`client.rs:252–254`).
- **The synthetic login tool.** `mcp__<server>__authenticate` is offered per server in `NeedsAuth` when a login can succeed (`tools/mcp_auth.rs`, `manager.rs:559–571`).

**Good**
- The credential file discipline is good: locked, atomic, 0600, tested (`auth.rs:642–697`).
- The URL is shown before waiting, so a browser that did not open still leaves a path.
- A refused token is not chased onto SSE (`client.rs:264–269`, tested `tests/mcp_auth.rs:271`).
- No round trip happens for servers never logged into (`auth.rs:339–343`).
- The callback buffer is bounded (8 KiB), and the callback is not `Debug` (`auth.rs:505–511`).

**Wrong or weak (by severity)**
1. **A token issued without `expires_in` is unusable right after a successful login.**
   - `save` stores `expires_at: None` (`auth.rs:271–273`), and `load` then sets no `expires_in` (`auth.rs:232–238`).
   - rmcp's `get_access_token` treats a missing `expires_in` as 0 and refreshes (`rmcp:src/transport/auth.rs:587–596`). Without a refresh token that fails, `stored_access_token` returns `None` (`auth.rs:352`), the reconnect inside `authenticate` goes out without a token, and the server answers 401 → `NeedsAuth`.
   - Meanwhile `/mcp` reports "signed in" (`auth.rs:390–393`).
   - Providers that issue non-expiring tokens (GitHub OAuth apps, for example) therefore cannot be used. No test covers a token without a lifetime (`tests/mcp_auth.rs:147–175` always sets one).
2. **Configured `oauth.clientId`, `clientSecret`, `authUrl` and `tokenUrl` are parsed and never used.**
   - Only `scopes` and `redirectUri` are read (`mcp.rs:363–385`; `auth.rs:440–455`). `grep` finds no other reader.
   - `OAuthState::new(server_url, None)` always takes rmcp's discovery + DCR path.
   - A server without DCR (pre-registered clients only) cannot be logged into, although the config accepts the settings.
3. **No refresh during a session.** The token is a static header. When it expires mid-session, calls fail. If the failure surfaces as a transport error, the call triage reconnects and the connect path refreshes. If the server answers inside the protocol, the error is `Answered` and the call fails. Either way there is no proactive refresh and no expiry margin: a token valid for 1 more second is presented as is.
4. **Discovery runs on every connect of a signed-in server**, with no deadline (see §3.1).
5. **401 detection is a substring match on `"401"`** among others (`client.rs:472–483`).
   - Any error text containing those digits matches: a port such as `127.0.0.1:4010`, or a stdio server's stderr tail. That tail is appended to stdio connect errors (`client.rs:243`) and can contain line numbers or ids.
   - The match marks the server `NeedsAuth` (`manager.rs:373–377`), including stdio servers, where no login exists.
   - The tests pin only the positive wordings (`client.rs:508–531`).
6. **The callback listener is weak.**
   - It accepts exactly one connection and does one `read` (`auth.rs:544–562`). A preconnect, a favicon request, or a segmented request line ends the login with "no authorization code".
   - A configured `redirectUri`'s host and path are ignored: the listener always binds 127.0.0.1 and never checks the path (`auth.rs:513–541`).
7. A DCR client secret is never persisted. rmcp returns only the id, and `save` copies a secret only from a previous entry (`auth.rs:285–300`). Confidential registrations break on the next refresh.
8. With `oauth` absent or `true`, the token from a stored sign-in is sent to whatever URL the config names. Tokens are keyed by URL, so this is contained, but nothing stops an http (non-TLS) URL from receiving one (§7).

## 6. Interface

**What it does**
- **`/mcp`** lists each server as `name [transport] status · N tools · auth-status — error` after probing (`interactive_mode.rs:3936–3976`).
- **Subcommands:** `reconnect <s>`, `login <s>`, `logout <s|all>`, `reload`, `show <s>` (config + status + error), `import [user] <json>`, `remove [user] <s>`, `lend [off]` (`interactive_mode.rs:3977–4310`).
- **Startup.** One warning, "N of M MCP servers need attention — see /mcp" (`interactive_mode.rs:3913–3933`).
- **Footer.** A summary via non-blocking `try_entries` (`components/footer.rs:218–230`).
- **Tool rows.** `SERVER tool key: value…` with at most 4 arguments, 48 characters per value, and a 12-line preview (`tools/mcp_render.rs:22–34`).
- **No command-line subcommand.** There is no `notagent mcp …`.
- **No logs.** No `tracing` call exists in `src/core/mcp*`. A server's stderr is shown only when connecting fails, as the last 10 lines of up to 200 characters each (`client.rs:69–76`). After a successful start, stderr is drained and discarded.

**Good**
- The failure reason travels with the entry and appears in `/mcp` and `/mcp show`.
- Bare `/mcp` probes, so a dead server is not listed as connected.
- The login URL is printed the moment it exists.

**Wrong or weak**
1. Bare `/mcp` can block for up to 300 s per hung server (§3.4).
2. A server's runtime stderr is never visible. Diagnosing a server that misbehaves after startup needs tools outside the agent.
3. MCP is unavailable in print, json and rpc modes (§3), so headless use has no MCP at all.

## 7. Security

**What it does**
- Project-file commands run only after a trust decision (§2).
- The stdio child **inherits the whole agent environment** plus `env` (`client.rs:201–204`, tokio default). That includes provider API keys, so every MCP server, including project-defined ones, receives them.
- Descriptions are truncated, not sanitised. Server instructions are not used, which removes one injection channel.
- No URL rules apply: `http://` to any host is accepted, and bearer tokens and headers are sent over it.
- Header values are not logged, because nothing is logged. The arguments and results of tool calls go into the session journal like those of any tool. Tokens never enter the journal.

**Good**
- Trust is bound to content. The credential file is 0600 and excluded from tools by policy (`src/core/permissions/policies.rs:144`).
- MCP tools are unreachable from subagents by construction (`tools/mcp.rs:283–299`).
- Lend requires a random bearer token and is bound to loopback (`lend.rs:131–145, 187–198`).

**Wrong or weak (by severity)**
1. **Secrets leak into every server's environment** through full environment inheritance.
2. **Trust outlives project trust** (§2.2).
3. **No https requirement** for tokens or OAuth. A configured `http://` remote receives the bearer token in clear.
4. **Descriptions are prompt input.** 128 tools × 1024 characters of server-controlled text enter the system prompt verbatim, with no marking of origin.
5. Lend compares tokens by `BTreeMap` lookup (`lend.rs:200–211`), which is not constant-time. On loopback that is low risk.

## 8. Robustness

Ordered by severity. Each is verified by reading. Section references point to the full description.

1. Serial and unbounded startup (§3.1).
2. MCP is lost on session replacement (§3.2).
3. Process trees and Windows `.cmd` (§3.3).
4. A token without a lifetime makes login useless (§5.1).
5. Network waits are held under locks: `probed_entries`, `connect_locked`, and the 300 s ping (§3.4).
6. The reconnect race spawns duplicate children (§3.5).
7. Unbounded buffers:
   - rmcp's line codec has no maximum line, so a stdio server that writes 1 GB without a newline is buffered in memory;
   - images in results are unbounded;
   - the stderr `lines()` reader has no line cap either: the tail is cut to 200 characters *after* the whole line has been read (`client.rs:92–95, 224–226`).
8. Swallowed errors:
   - the trust store save (`agent_session.rs:2343`);
   - the cancel notification send (`client.rs:367`);
   - `close()` results (`client.rs:460`);
   - a corrupt credential file reads as empty (`auth.rs:84–89`), which is deliberate;
   - `McpTokenStorage::store` turns a panicked blocking task into an empty store (`auth.rs:177–179`).
9. **Cost that grows with the configuration.** `entries()` and `servers_needing_auth()` take the map lock once per server (`manager.rs:247–257, 545–553`). Acceptance checks duplicates by linear scan, which is O(n²) for up to 128 tools (`manager.rs:658–663`). Nothing grows with session length.
10. Synchronous file I/O in async paths:
    - `McpCredentialStore::load` inside `stored_access_token` and `auth_status` (`auth.rs:341, 383`);
    - the config and trust reads (`mcp.rs:456, 630`) during load and reload.

## 9. Tests

**Covered (run, all pass)**
- **`tests/mcp_client.rs` (30)**, against `src/bin/mcp_test_server.rs`, a hand-written stdio server with misbehaviour modes (`mcp_test_server.rs:1–24`):
  - handshake, discovery and call;
  - concurrency;
  - handshake and call deadlines, each separately;
  - error versus transport classification;
  - death mid-call;
  - a server that never reads stdin;
  - malformed schema;
  - a 1 MB result;
  - close and drop end the child;
  - the retry policy, counted through a journal file: once, no retry on a server error, reconnect on death, no repeat after a timeout;
  - a failing server leaves the others working;
  - the removed-server message;
  - reconnect;
  - the tool cap;
  - cancellation (immediate, not retried, no child left);
  - the stderr tail;
  - `cwd`.
- **`tests/mcp_auth.rs` (10)**, against a raw-TCP fake server that answers 401 and serves well-known metadata:
  - 401 → `NeedsAuth`;
  - no token on the wire when none is stored;
  - a stored token reaches the wire;
  - a refused token does not fall back to SSE;
  - `oauth:false` never sends a token;
  - an expired token is refreshed, not presented;
  - error paths for logins that cannot happen.
- **`tests/mcp_lend.rs` (1)** and **`tests/mcp_lend_session.rs` (1)**: lend serves only what it lends, through the permission chain.
- **`tests/interactive_e2e/mcp.rs` (1)**: `/mcp` argument handling with nothing configured.
- **Unit tests** in each module: config parsing, merge, hash, templates, trust, names, filters, output conversion, credential store, callback parsing.

**Not covered**
- Streamable HTTP and SSE against a real MCP server: the only HTTP tests use a server that always answers 401.
- A full OAuth login (DCR → callback → exchange).
- A token without `expires_in`.
- Configured `clientId`.
- Process trees: grandchildren.
- Windows anything.
- Startup with several slow servers.
- Session replacement.
- `list_changed`.
- Elicitation and sampling requests.
- The concurrent reconnect race.
- Non-UTF-8 stderr.
- `accepts_images` wiring.
- A false positive in 401 detection.
- Trust revocation.

## 10. Size and dependencies

- **Size.** About 3,650 production lines (table in §0). Lend (~320) and the authenticate tool (~190) are optional. The core client (config + client + manager + call + output) is about 2,130 lines. OAuth glue is about 625 lines, and it relies on rmcp for all OAuth protocol logic.
- **External crates for MCP:**
  - `rmcp 0.10` with the client, child-process, SSE, streamable-HTTP, auth and server features;
  - `oauth2 5` (rmcp's token types);
  - `reqwest`;
  - `axum 0.8` (lend only);
  - `sha2` (hashes);
  - `url`;
  - `uuid` (lend tokens);
  - `tokio` / `tokio-util`.
- **Reusable as a library.** Not as it stands: it lives inside the `notagent` crate and depends on `crate::config`, `crate::utils::atomic_write`, the TUI theme, and the session. As algorithms, these pieces are self-contained and portable:
  - the name qualification;
  - the error taxonomy and triage;
  - the trust store;
  - `output.rs`;
  - the credential update discipline.

## Lend: what it is, and whether a minimal agent needs it

"Lend" (`/mcp lend`) is the **server** direction. The agent starts one process-wide streamable-HTTP MCP endpoint on `127.0.0.1:<random>/mcp` (`lend.rs:146–185`) and issues a per-session bearer token (`lend.rs:131–145`). It prints a `.mcp.json` snippet so that **another** agent can call this session's active tools (`lend.rs:104–117`, `interactive_mode.rs:4112–4140`). Borrowed calls go through the session's permission chain, not straight to the tool (`lend.rs:20–27`, `agent_session.rs:5725–5810`; tested). The token is revoked when the endpoint value drops (`lend.rs:120–129`). The listener itself lives until the process exits.

A minimal agent does not need it. It is not part of being an MCP client. It needs the SDK's server half and an HTTP server (axum). It also adds a local network surface that runs the agent's tools, including `bash`.

## Strengths worth keeping (ranked)

1. **A precise error taxonomy with a matching recovery policy.** The taxonomy is answered / timed out / closed / ambiguous / connect / cancelled (`client.rs:27–67`). The policy: no retry on an answer or a timeout, a probe then one retry for an ambiguous failure, one reconnect for a closed transport, and an explicit "may have run twice" note (`call.rs`, `tools/mcp.rs:130–140`). It is tested by attempt counting.
2. **Cancellation and deadlines done by the client itself.** There are two deadlines, startup and call (`mcp.rs:18–28, 137–151`). On expiry or abort, exactly one `notifications/cancelled` carrying a reason is sent (`client.rs:315–369`). Tested.
3. **Tool names safe for every provider.** Sanitising, case preservation, digest shortening, collision handling, and built-in precedence (`manager.rs:106–200`, `tools/mcp.rs:178–200`). This protects the whole request from one bad name.
4. **Stdio hygiene.** The stderr drain prevents pipe deadlock, and the tail of the server's own last words is attached to a failed start (`client.rs:69–122, 215–243`). Tested, including a server that never reads stdin.
5. **Result conversion that never drops silently.** Text resources are inlined, links rendered, uncarryable blocks named, and structured content kept (`output.rs`).
6. **Content-bound project trust** (`mcp.rs:558–619`) and a correctly locked, atomic, 0600 credential store that keeps the refresh token (`auth.rs:95–135, 250–313`).
7. **Bounded manifests.** 128 tools per server, 1024 characters per description, allow and deny lists in the server's own naming (`manager.rs:13–18, 625–651`).
8. **The misbehaving test server.** A small hand-written stdio server with modes for each failure (`src/bin/mcp_test_server.rs`). This is the best reusable test asset.

## What a port into notagent-lite needs

Context from `docs/ARCHITECTURE.md`:
- MCP is **not** in the core ("What is deliberately not in the core"). The core exposes the `registerMcpServer` registry (`src/extensions/mcp-servers.ts`) and pi's config shape (`src/extensions/types.ts:2342–2460`). A port is therefore an extension or package that reads the configuration and registers tools through the extension API.
- D3 requires the tool declarations to be computed at session start and reused byte for byte.

**Take unchanged (as algorithms; the code is Rust)**
- The error taxonomy and the triage policy of `call.rs`, including the "may have run twice" note. Build the probe on a short dedicated deadline, not the call deadline.
- Cancellation semantics: one `notifications/cancelled` with a reason on abort or deadline, and separate startup and call deadlines with notagent's defaults (30 s / 300 s) and fallback chain.
- Name qualification `mcp__<server>__<tool>` with the `[A-Za-z0-9_-]{1,128}` alphabet, run collapsing, case preservation, and the SHA-256 suffix. Route by a bound record, never by parsing the name.
- Tool caps and allow/deny lists (deny wins, empty allow list keeps nothing).
- The conversion rules of `output.rs`: inline text resources, render links, name what cannot be carried, keep structured content. Change the truncation (see below).
- The stderr drain with a bounded tail attached to connect failures.
- The credential update discipline: read-modify-write under an inter-process lock, atomic replace, 0600, keep the old refresh token. In notagent-lite, use `src/fs` atomic replacement (D8).
- The test plan, including a hand-written misbehaving stdio server driven by mode arguments and a journal file for counting attempts.

**Adapt**
- **Config:** read pi's shape as `src/extensions/mcp-servers.ts` validates it: `type`, `enabled`, `${VAR}` interpolation, `oauth.clientId` / `callbackUrl` / `callbackPort` / `scope`, and `timeout`. Do not use notagent's `{{.env.X}}`, `disable` or `redirectUri`.
  - Keep notagent's rule that an unknown variable is left visible rather than emptied.
  - Do not reject unknown top-level keys.
  - Decide explicitly which files are read (a project file next to the user file), and gate the project file only through `src/resources/project-trust.ts`. Do not keep a second trust store that can outlive project trust.
- **Lifecycle:**
  - Connect all servers **concurrently** and **in the background**.
  - Bound every network step, including OAuth discovery and refresh.
  - Never hold a lock across network I/O.
  - Re-establish servers for every replacement session (D4 staged replacement), or share one owner across replacements explicitly.
  - Provide MCP in every mode, not only interactive.
- **D3 tool stability:** compute the MCP tool set once per session.
  - Wait a bounded time for servers at session start, then freeze.
  - A server that fails or arrives late does **not** add or remove declarations mid-session. Its frozen tools answer with a clear error until the user explicitly reloads, which counts as a user-requested tool-set change.
  - Drop the model-triggered authenticate tool that swaps itself for the real tools inside a turn. If a login tool is offered, a successful login applies at the next explicit reload or session.
  - Handle `tools/list_changed` by recording that tools changed and telling the user, not by changing declarations.
- **Process:** spawn stdio servers through `src/process`, which owns the tree (process group on POSIX, tree termination on Windows). `spawnOwned` writes a fixed stdin string and closes it (`src/process/index.ts:12–18, 108–113`), so it needs a long-lived bidirectional variant. Shut down gracefully: close stdin, wait a bounded time, then terminate the tree. Resolve `.cmd` / `.bat` shims on Windows. Pass an explicit environment that does not include provider keys.
- **Transports and OAuth:** in TypeScript, use `@modelcontextprotocol/sdk` for framing, transports and OAuth (discovery, DCR, PKCE). It is not in `package.json`, so the owner must decide on it. Use `src/process/open-browser.ts` for the browser step.
  - Implement pre-registered `clientId` (secret), which notagent parses but ignores.
  - Treat a token without `expires_in` as non-expiring.
  - Refresh before expiry with a margin, and on a 401 during a call.
  - Detect "needs auth" from the HTTP status, not from text.
  - Run the callback server on loopback, accept several requests until the one with the matching path and `state`, and honour the configured host and path.
- **Results:**
  - Truncate head-first (or head + tail) with a saved full copy, as the built-in tools do.
  - Bound the image count and size.
  - Decide image delivery from the model's input capability.
  - Refuse arguments that are not an object.
- **Interface:**
  - `/mcp` status must not ping under locks with the call deadline. Use cached state, plus an explicit probe with a short deadline.
  - Keep a bounded stderr ring per server that the user can view.

**Do not carry over**
- **Lend** (`lend.rs`, `/mcp lend`): a server feature, an extra network surface, and axum.
- Legacy SSE fallback: the notagent-lite registry already rejects `type: "sse"` (`src/extensions/mcp-servers.ts:71`). Also drop the silent fallback that replaces the real error.
- Text-matched 401 detection (`client.rs:472–483`).
- `accepts_images` tied to `images.autoResize` (`agent_session.rs:1557`).
- The separate `mcp-trust.json` store and its non-atomic save.
- Full environment inheritance for stdio children.
- Mid-session tool-set changes from reconnect, login, logout or the `/mcp` probe.
- The unreachable `Removed` state and `split_qualified_name`.
- Silently declined elicitation. Either support it through the UI, or do not let the SDK answer for the user without telling them.
