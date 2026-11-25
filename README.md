# notagent-lite

A minimal terminal coding agent in TypeScript. The binary is `notagent-lite`.

notagent-lite is modelled on pi 1.6.0. It uses pi’s provider package and a fork of pi’s differential terminal
renderer. It supports a subset of pi’s extension API, documented in `COMPATIBILITY.md`. Context folding,
hooks and the chat layout follow the notagent specifications in `docs/spec/`. The design references
pi’s audit findings in `docs/audit/`.

## Status

Version 0.1.0. Built and tested on macOS with Node 26. Tests use faux providers without API keys.
The isolated npm install check uses the local npm cache.
Every model test uses pi-ai's faux provider.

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

## What it does

- **Tools**: `read`, `write`, `edit`, `bash` (default set) and `grep`, `find`, `ls`, with pi-style tool names and notagent-lite’s file and shell implementations. On Windows the shell tool is `powershell` (PowerShell 7, else Windows
  PowerShell 5.1); set `shellPath` in the settings to choose another shell on any platform.
- **Run modes**: interactive, print (`-p`), JSON event stream (`--mode json`), and a subset of pi’s
  JSON Lines RPC protocol (`--mode rpc`). RPC replies to `export_html` with an unsupported error.
- **Sessions**: an append-only JSONL tree in pi's format under `~/.notagent-lite/agent/sessions/`; `-c` continues,
  `-r` / `/resume` picks one, `/tree` and `/fork` branch.
- **Context folding**: `context_fold` with a summary covers the oldest unfolded step through the newest
  finished step. A reminder names the range, and the model can fold alongside its next tool calls.
  The original work can be restored. Setting `contextFolding` (default on). See `docs/spec/context-folding.md`.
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

## MCP, code mode and tool search

Put an `mcpServers` object in the agent directory’s `mcp.json` or in a trusted project’s
`.notagent-lite/mcp.json`. For example:

```json
{
  "mcpServers": {
    "docs": {
      "url": "https://docs.example.com/mcp",
      "description": "Search project documentation",
      "exposure": "codemode"
    }
  }
}
```

`codemode` is the default. Scripts can discover tools with `searchTools()` and inspect a
server with `describeNamespace("mcp__docs")`. Use `deferred` to expose tools on demand through
`tool_search`, `direct` to include tools in the initial request, or `hidden` to keep tools
out of reach. `toolExposure` overrides individual remote tool names or `*` patterns.
The first request waits up to ten seconds for direct servers, then uses a fixed declaration
snapshot. Use `/mcp reconnect <server>` or `/reload` to take a new snapshot.

Use `/mcp` for status, logs, exposure changes and OAuth sign-in. The terminal subcommands
are `notagent-lite mcp add`, `remove`, `list`, `login` and `logout`. Use `--no-mcp`
to disable the built-in for one run. MCP supports stdio and Streamable HTTP. Configured
headers and tokens require HTTPS or a loopback HTTP URL.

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
