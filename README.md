# notagent-lite

A minimal terminal coding agent in TypeScript. The binary is `notagent-lite`.

notagent-lite is modelled on pi 1.6.0. It uses pi’s provider package and a fork of pi’s differential terminal
renderer. It supports a subset of pi’s extension API, documented in `COMPATIBILITY.md`. Context folding,
hooks and the chat layout follow the notagent specifications in `docs/spec/`. The design references
pi’s audit findings in `docs/audit/`.

## Status

Version 0.1.0. Built and tested on macOS with Node 26. Model tests use faux providers or intercept requests locally without real API keys.
The isolated npm install check uses the local npm cache.

### Windows

The GitHub Actions matrix includes Windows on Node 22 and 26. The tests in `test/windows/` cover
real Windows PowerShell 5.1 and PowerShell 7 discovery and script transport, native process-tree
termination and pipe drain, Windows file paths and mutation locking, session journals and atomic
settings and credential replacement, the built CLI and extension imports, and offline installation
from a local npm tarball. The Windows job has yet to run.

## Build and run

```sh
npm install
npm run build
node dist/cli.js            # interactive
node dist/cli.js -p "..."   # one-shot, prints the final answer
```

From the sources, without a build of the application: `npm run build --workspace @notagent-lite/tui` once,
then `node src/cli.ts`. Node 22.19 or newer. `npm pack` builds the CLI, declarations and bundled renderer.

API keys come from the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, … as in pi-ai) or from
`notagent-lite auth` / `/login`; they are stored in `~/.notagent-lite/agent/auth.json`.

The built-in ClinePass provider (`cline-pass`) uses `CLINE_API_KEY` or a Cline API key entered through
`/login`. View its eight models with `notagent-lite --list-models cline-pass` or select one with
`notagent-lite --provider cline-pass --model cline-pass/kimi-k3`.

On interactive exit, recorded token usage prints on one line, with a resume command when the
session is saved. In fullscreen, set `fullscreenExitOutput: "resume-hint"` to leave the summary
without replaying the transcript into scrollback.

Regular mode keeps transcript rows in terminal scrollback. Set `terminal.resizeReflowMaxRows`
in settings to choose how many transcript rows are replayed. The automatic cap is 1,000 rows
by default, 3,500 in WezTerm, 9,001 in Windows Terminal and 10,000 in Alacritty. Set it to
`0` to replay every transcript row. Regular mode still clears the screen and scrollback on a
resize or in-app session switch, including output from before launch. Use `tuiMode: "fullscreen"`
to browse the whole saved session.

Press Up to recall prompts from previous sessions. History is stored privately in the agent
directory's `history.jsonl` by default (`history.persistence: "save-all"`). Set `history.maxBytes`
to change the 1 MiB limit (0 disables trimming). Turn off persistence with
`history.persistence: "none"` or **Save prompt history** in `/settings`.

Terminal notifications announce completed runs and questions when you switch away. Toggle **Terminal
notifications** in `/settings` or use `notifications.enabled`. Change `notifications.condition`
from `"unfocused"` to `"always"` to include focused windows. `notifications.method` defaults to
`"auto"` and also accepts `"osc9"`, `"osc777"` or `"bel"`.

The terminal title shows the session name and workspace directory, with a working indicator
during a run. `autoSessionName` controls automatic naming, `/name` sets a name manually, and an
extension's title takes precedence.

## What it does

- **Tools**: `read`, `write`, `edit`, `bash` (default set) and `grep`, `find`, `ls`, with pi-style tool names and notagent-lite’s file and shell implementations. On Windows the shell tool is `powershell` (PowerShell 7, else Windows
  PowerShell 5.1); set `shellPath` in the settings to choose another shell on any platform.
- **Run modes**: interactive, print (`-p`), JSON event stream (`--mode json`), and a subset of pi’s
  JSON Lines RPC protocol (`--mode rpc`). RPC replies to `export_html` with an unsupported error.
- **Sessions**: an append-only JSONL tree in pi's format under `~/.notagent-lite/agent/sessions/`; `-c` continues,
  `-r` / `/resume` picks one, `/tree` and `/fork` branch.
  Interactive sessions get a name from their first prompt and show it under the model.
  Automatic naming costs one small extra model request per new session. Turn it off with
  `autoSessionName: false` or the **Automatic session names** row in `/settings`.
- **Context folding**: `context_fold` with a summary covers the oldest unfolded step through the newest
  finished step. A reminder names the range, and the model can fold alongside its next tool calls.
  Use `restore_to_file` to inspect the original transcript with `read` or `grep` and preserve the prompt
  cache. Use `unfold` to bring the work back into live context, which can re-send everything from the
  fold's start. Setting `contextFolding` (default on). See `docs/spec/context-folding.md`.
- **Compaction** when the context window fills up, as in pi.
- **Hooks**: shell commands in `~/.notagent-lite/agent/hooks.json` and, for trusted projects, `.notagent-lite/hooks.json`,
  run at lifecycle events; `PreToolUse` and `UserPromptSubmit` can refuse. See `docs/spec/hooks.md`.
- **Extensions**: the supported pi extension API subset. Extensions are discovered in `~/.notagent-lite/agent/extensions`,
  `.notagent-lite/extensions` (trusted projects), the corresponding pi directories (`~/.pi/agent/extensions`,
  `.pi/extensions`), through `-e <path>` and through pi packages (`notagent-lite install npm:…`). What is the same,
  what is adapted and what is absent: `COMPATIBILITY.md`.
- **Skills and prompt templates** use pi's formats and require trust for project discovery. This
  includes `.agents/skills` in the working directory and its ancestors. The user's `~/.agents/skills`
  is a user resource. Automatic context files such as `AGENTS.md` and `CLAUDE.md` in the project
  directory and its ancestors require project trust. The user-level context file loads in any project
  when automatic context loading is enabled.

Slash commands in the interactive mode: `/model`, `/thinking`, `/new`, `/resume`, `/fork`, `/tree`,
`/compact`, `/name`, `/session`, `/settings`, `/theme`, `/login`, `/logout`, `/hooks`, `/trust`, `/reload`, `/copy`,
`/hotkeys`, `/help`, `/quit`, plus the commands of extensions, skills and prompt templates. `!command`
runs a shell command, `!!command` runs one without adding it to the context.

## What is different from pi

The reasons are in `docs/ARCHITECTURE.md`; each decision names the audit findings it answers.

- The session file is the only transcript. The model’s context and the runtime’s folded and unfolded caches are derived from it.
- One owner per run: a prompt can be aborted from the moment it is accepted, queued input has explicit
  states, and every started tool call gets exactly one result.
- Folding works oldest first and preserves the prompt prefix before the fold. It rejects folds that
  would leave a larger uncached tail than they save. On Anthropic, notagent-lite pins a cache breakpoint on
  the newest fold summary. The footer shows the cache hit rate (`CHR`).
- One shell dialect per session for model tools, `!` commands, RPC Bash and hooks. Extension `exec`
  directly spawns an executable with its argument list.
- Files are replaced atomically; one process writes a session at a time.
- Project settings, hooks, extensions, skills, prompt templates, themes, system prompts, packages and context files
  require trust. `--trust` (`--approve`, `-a`) and `--no-trust` (`--no-approve`, `-na`) apply to the current
  invocation. With gated resources present, user and CLI extensions can decide first, followed by the
  closest saved decision and the global `defaultProjectTrust` setting. `ask` prompts in the interactive
  mode and skips gated resources in print, JSON and RPC. Empty projects use any applicable saved
  decision and otherwise stay undecided. `/trust` shows the active decision, saves a directory or parent
  choice, and reloads the session.
- `grep` uses ripgrep when it is installed and a built-in search otherwise.
- Not in the core: MCP client, sub-agents, code mode, tool search, cache warming, HTML export, session
  sharing, telemetry, self-update. The extension API members around them are real registries, so an
  extension can supply the feature.

Known limits are listed where they apply: `COMPATIBILITY.md` for the extension surface,
`packages/tui/PATCHES.md` for the renderer fork. On Windows, the tree-kill path requires the shell’s
root process to be running when it terminates descendants.
In the `notagent-lite` binary, print, JSON and RPC reserve stdout for mode output. The worker redirects console
and stream writes, native writes to file descriptor 1, and inherited child stdout to stderr. Embedded
mode APIs only redirect JavaScript console and stream writes when they acquire an output channel.

## Run from the checkout

`./start.sh` runs the program from the sources of this checkout, without a build; every argument is
passed on. On Windows use `start.ps1` or `start.cmd`. With `--no-env` the script first removes the
model providers' credential variables from the environment, to try the program without keys:

```sh
./start.sh                 # interactive
./start.sh -p "question"   # one answer
./start.sh --no-env        # without provider keys from the environment
```

The built program (`npm run build`, then `node dist/cli.js` or `npm link`) is what a release ships.

## Session goals

Use `/goal <objective>` to start work that can span multiple runs. In interactive and RPC
sessions, the agent keeps going when idle until the goal finishes, stalls, is interrupted,
or reaches a limit. Use `/goal` to inspect progress and `/goal pause`, `/goal resume`,
`/goal edit`, and `/goal clear` to manage it. To set a token budget, ask the model to create
the goal with that budget. [Goal specification](docs/spec/goal.md)

## MCP, code mode and tool search

Put an `mcpServers` object in the agent directory’s `mcp.json` or in a trusted project’s
`.notagent-lite/mcp.json`.

```json
{
  "mcpServers": {
    "docs": {
      "url": "https://docs.example.com/mcp",
      "description": "Search project documentation"
    }
  }
}
```

For a local server, use `"command": "program"` and an `"args"` array in place of `"url"`.
Use `/mcp` for status, exposure changes and OAuth sign-in, or run
`notagent-lite mcp <add|remove|list|login|logout>` from the terminal.

With the default `codemode` exposure, the model gets the `codemode` tool and scripts discover
the live server catalogue through `searchTools()`. Use `deferred` to let `tool_search` add
tools on demand, `direct` to declare tools up front, or `hidden` to keep them unreachable.
`toolExposure` overrides exposure by remote tool name or `*` pattern. The first request waits up
to 10 seconds for direct servers. Late connections, catalogue changes and automatic reconnects preserve
the snapshot and the system prompt bytes. An explicit tool-set change such as loading a tool
through `tool_search`, reconnecting or changing exposure in `/mcp`, or running `/reload` can change the cache prefix.

Use `--no-mcp` to disable built-in MCP for one run. Put `"-builtin:mcp"`,
`"-builtin:codemode"` or `"-builtin:tool-search"` in the `extensions` setting to disable each
built-in by name. `--no-extensions` disables automatic loading. Use `-e builtin:<name>` to load
an individual built-in explicitly. Set `"autoEnableCodemode": false` alongside `mcpServers` to stop
MCP from enabling code mode automatically.

MCP supports stdio and Streamable HTTP through protocol version 2025-11-25. Legacy SSE transport,
server prompts, sampling, elicitation and MCP Apps are unsupported. Configured HTTP credentials
require HTTPS or loopback. A cancelled HTTP call may leave its response draining in the underlying
transport, whose size limits apply to individual frames. See the [MCP audit](docs/audit/05-mcp-pi.md).

## Repository

```
src/             the agent (see docs/ARCHITECTURE.md for the modules and their layering)
packages/tui/    fork of @earendil-works/pi-tui 1.6.0 with the fixes listed in PATCHES.md
test/            vitest suites, one directory per module
docs/audit/      the audit of pi: findings with file and line, and the design rules derived from them
docs/spec/       the specifications taken from notagent: chat look, context folding, hooks
```

## Development

```sh
npx vitest run test/<module>     # the tests of one module
npx vitest run                   # everything
npx tsc --noEmit                 # types
npx biome check .                # lint and format
npm test --workspace @notagent-lite/tui   # the renderer fork's own suite (Node test runner)
```

## Licence

MIT. See `LICENSE` and `NOTICE` (pi, © 2025 Mario Zechner, MIT; notagent, MIT).
