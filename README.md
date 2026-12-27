# notagent-lite

A lightweight terminal coding agent in TypeScript, built for orchestration in a terminal multiplexer.
It is the small sibling of [notagent](https://github.com/notagentdev/notagent) and runs pi extensions.

notagent-lite keeps the core small: four default tools, one session file per conversation, no plugin
pile. Features that not every user needs, such as sub-agents, stay in extensions.

## Status

The version is in `package.json`; every commit raises its patch number by one. Built and tested on
macOS with Node 26. Windows was tested by hand on Windows 11 with
Git Bash and Windows PowerShell 5.1. The package is not yet published on npm.

## Install

Node 22.19 or newer is required.

```sh
git clone https://github.com/notagentdev/notagent-lite.git
cd notagent-lite
npm install
npm run build
npm link            # puts the notagent-lite command on your PATH
```

To install on another machine without cloning, run `npm pack` in the checkout and then
`npm install -g notagent-lite-<version>.tgz` on the target machine.

## Quick start

```sh
notagent-lite                    # interactive
notagent-lite -p "question"      # one answer, printed to stdout
cat log | notagent-lite -p "why?"  # piped input goes before the question
notagent-lite -c                 # continue the last session in this directory
notagent-lite --list-models      # models of the providers you are signed in to
```

`/model` and `ctrl+p` switch the model. The last model you choose is saved as the default in
`~/.notagent-lite/agent/settings.json`, and the next new session starts with it. A resumed session keeps
the model it used. `--model` chooses a model for one run without saving it.

Sign in with `/login` in the interactive mode or with `notagent-lite auth`. API keys from the
environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and the other variables pi-ai reads) also work.
Credentials are stored in `~/.notagent-lite/agent/auth.json`.

The models come from pi-ai's catalog with three changes: Claude Opus 5.6 and Claude Sonnet 5.6 are added to
Anthropic, Amazon Bedrock and the gateways that list them, GPT-6.3 Astra is added to OpenAI and the Codex plan, and
GPT models before GPT-6 are left out. After a sign-in to Anthropic or Amazon Bedrock, the default model is Claude Opus
5.6 unless you saved another one. Anthropic requires 30-day data retention for Opus 5.6.

The built-in ClinePass provider uses `CLINE_API_KEY` or a Cline API key entered through `/login`:

```sh
notagent-lite --provider cline-pass --model cline-pass/deepseek-v4.1-flash-1017
```

Local models run through Ollama (`ollama`, `http://127.0.0.1:11434/v1`) or LM Studio (`lmstudio`,
`http://127.0.0.1:1234/v1`); any other OpenAI-compatible server is the `custom` provider. Activate one with
`/login` (the key is optional on this machine; `custom` asks for the address first) or with `OLLAMA_API_KEY`,
`LMSTUDIO_API_KEY`, or `CUSTOM_BASE_URL` and `CUSTOM_API_KEY`. The model list comes from the running server:
Ollama offers its loaded models (all pulled ones when none is loaded), LM Studio its loaded models, each with the
context window the server reports. The lists are read at startup (up to 15 seconds; `--offline` skips it) and
right after `/login`. A `baseUrl` in `models.json` moves Ollama or LM Studio to another address. A provider in
`models.json` with a wrong value is left out and named in an error; the others still load.

With `-p`, piped input that stays silent for 10 seconds is no longer waited for, and a warning says so.

## Features

- **Tools.** `read`, `write`, `edit` and a shell tool by default; `grep`, `find` and `ls` on request.
  The shell is bash. On Windows the agent uses Git Bash when Git for Windows is installed and gets
  `powershell` as a second tool for Windows-only tasks; without Git Bash it uses PowerShell 7 or Windows
  PowerShell 5.1. Set `shellPath` to choose another shell.
- **Files and images in a prompt.** `@path` in a message or on the command line attaches a file; `@"my dir/a.png"`
  quotes a path with spaces. An unquoted `@name` that names no file stays plain text. In the interactive mode an
  image can also be pasted. Images are made smaller (2000x2000 at most by default) and converted to a format that
  providers accept, the same as in `read`. `"images": { "autoResize": false }` keeps their size, and
  `"images": { "blockImages": true }` sends no image from the session to the model. An image from an MCP server is
  always checked and made small enough; one that cannot be decoded is saved to a file instead.
- **Shell deadlines and background tasks.** A shell command has a deadline (600 s by default). In the
  interactive and RPC modes a command that reaches it moves to the background instead of being killed,
  and `ctrl+b` moves the running command to the background by hand. The agent can also start a command
  in the background. When a task ends, the agent gets a notice and continues on its own. `task_list`,
  `task_output` and `task_stop` manage running tasks. On macOS and Linux, processes that a command leaves running
  with `&` or `nohup` are stopped when it ends, and the result says so; a server belongs in a background task. A saved
  output file holds at most 64 MB. See [background tasks](docs/spec/background-tasks.md).
- **Context folding.** The agent folds finished work into a summary it writes itself. The original stays
  in the session file and can be unfolded or read again. Folds go oldest first, so the prompt cache
  before a fold stays valid. Each fold lists the results behind it, so the agent can read one back by its
  id. If the agent ignores the reminder to fold, notagent-lite folds on its own (switch: `/settings`,
  "Automatic folding"). The footer shows the cache hit rate (`CHR`). See
  [context folding](docs/spec/context-folding.md).
- **Compaction** when the context window fills up, as in pi. A history that is larger than the model's window, for
  example after a switch to a smaller model, is summarized in several requests. After a failed automatic
  compaction the next attempt waits for some requests.
- **Session goals.** `/goal <objective>` starts work that continues across turns until the goal is done,
  stalls or reaches a budget. Three automatic turns in a row without a tool call count as stalled. See
  [goals](docs/spec/goal.md).
- **Problem reports in unattended runs.** In print, JSON and RPC mode the agent can report a problem with
  its task or environment (a missing file, a rejected credential, a tool that fails silently) with
  `report_problem`. Reports go to stderr and into the session file; the run continues.
- **Hooks in Claude Code format.** Commands, HTTP requests, MCP tools, prompts and small agents run at lifecycle
  events and can refuse, change or continue the work. Declare them in `~/.notagent-lite/agent/hooks.json` or in the
  `hooks` key of `settings.json` (in a trusted project also under `.notagent-lite/`). "Hooks of Claude Code" in
  `/settings`, off by default, also runs those of your Claude Code settings. `/hooks` lists them. See
  [hooks in Claude Code format](docs/spec/claude-hooks.md) and the older [native format](docs/spec/hooks.md).
- **Extensions, skills and prompt templates** in pi's formats. Skills follow the
  [Agent Skills](https://agentskills.io/specification) format. Extensions load only from
  `~/.notagent-lite/agent/extensions`, `.notagent-lite/extensions` in trusted projects, `-e <path>` and
  pi packages (`notagent-lite install npm:<package>`), not from pi's own directories. What is supported is
  listed in [COMPATIBILITY.md](COMPATIBILITY.md).
- **MCP, code mode and tool search** as built-in extensions. Configure servers in
  `~/.notagent-lite/agent/mcp.json`; manage them with `/mcp` or `notagent-lite mcp`. A server can ask you for
  input in a form or send you to a web page.
- **Sessions.** An append-only JSONL tree in pi's format under `~/.notagent-lite/agent/sessions/`.
  `/resume`, `/tree` and `/fork` navigate it. `/fork` and `/tree` put the chosen prompt back into the editor with
  its images. A cut line or NUL bytes at the end of the file, as a crash or a power loss can leave them, are removed
  when the session is opened, and a notice names the line. A prompt that could not be saved returns to the editor.
- **Run modes.** Interactive, print (`-p`), JSON event stream (`--mode json`) and JSON Lines RPC
  (`--mode rpc`).
- **File changes of shell commands.** In a Git repository, a shell command that changes files lists them
  below its output (`Updated src/a.ts +2 -1`) with their diffs; after a git step that can move the working tree,
  such as `git switch`, the diffs show with `ctrl+o`. They come from a snapshot of the
  working tree before and after the command, not from the model, and the model does not see them. Turn it off
  in `/settings` or with `"shellFileChanges": false`. "Prefer shell edits" in `/settings` (`"shellEdits": true`,
  off by default) tells the model to make small, mechanical file changes in the shell. See
  [file changes of shell commands](docs/spec/shell-file-changes.md).
- **Experimental features.** `/experimental` switches ten measures that try to save tokens:
  `compactPrompt`, `unchangedReads`, `leanMutations`, `shellPreview`, `searchPreview`, `repeatBreaker`,
  `pruneOutputs`, `quietShell` (the model marks shell commands whose output it does not need, and a
  successful one returns only `ok`), `thenRun` (an edit or write call can run a check right after the change)
  and `packOutputs` (large results shrink to their start and end after two requests, and the model can read
  the original by id). `thenRun` and `packOutputs` are on by default, the others are off. A change applies
  to new sessions (`/new`), and the footer shows `exp N` while N of the others are on. `--experimental name,name` turns on exactly those features for one run without changing settings.
  See [experimental features](docs/spec/experimental.md) and the
  [measurements](docs/token-diet/measures.md).
- **Project trust.** Project settings, hooks, extensions, skills and context files load only in trusted
  projects. `--approve` (`-a`) trusts the project for one run.

notagent-lite never asks for tool approval by itself; only a hook or an extension can ask or refuse. Run it in an
environment where that is acceptable.

## Settings

`/settings` changes the common settings. All of them are in `~/.notagent-lite/agent/settings.json`, and in
`.notagent-lite/settings.json` for a trusted project. The file may contain comments; a change made by the program
keeps them. If the file is a symbolic link, the file it points to is changed and the link stays.

- `npmCommand` runs npm for packages through another command, such as `["mise", "exec", "node@24", "--", "npm"]`.
- `claudeHooks` chooses which hooks of a Claude Code installation run here too: `{"user": true}` for `~/.claude`,
  `{"project": true}` for `.claude` in a trusted project, `{"plugins": ["<directory>"]}` for plugins. Default: none.
- `disableAllHooks` turns off every hook.
- `websocketConnectTimeoutMs` limits the time to open a WebSocket to a provider.
- `httpIdleTimeoutMs` limits how long a provider may stay silent, before its answer and within it; then the request
  fails and is retried. `"disabled"` waits without end, which a slow local model can need. Default: 5 minutes without any
  data, and 15 minutes when the server only keeps the connection open without output of the model.
- `httpProxy` from pi is accepted but has no effect yet.

## Orchestration

notagent-lite is made to run as a worker inside a terminal multiplexer such as
[notmux](https://github.com/notagentdev/notmux). A typical worker start:

```sh
notagent-lite --approve --session-id <uuid> --append-system-prompt brief.md "Read the brief and start."
```

- `--approve` skips the trust dialog, so an unattended start never blocks.
- `--session-id` opens or creates the session with that exact ID; `--session <id>` resumes it later.
- `--append-system-prompt` takes text or a file path.
- Hooks report the agent's state (turn started, stopped, interrupted) to the multiplexer.
- A `Stop` hook can keep a worker going until its work is done, up to eight times in a row. This one runs the tests and
  gives their output back to the model when they fail:

  ```json
  { "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "npm test >&2 || exit 2", "timeout": 300 }] }] } }
  ```

- `--init-only` runs the `Setup` and `SessionStart` hooks and exits; `--init` and `--maintenance` run the `Setup` hooks
  before a print run.

## How it differs from pi

- The session file is the only transcript. The model context is derived from it.
- One owner per run: a prompt can be aborted from the moment it is accepted, and every tool call gets
  exactly one result.
- Context folding in addition to compaction, designed to keep the prompt cache.
- Files are replaced atomically, and one process writes a session at a time.
- Project resources require trust.
- Sub-agents are not built in. The extension API is there, so an extension can add them.

The reasons are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Known limits of the extension surface are
in [COMPATIBILITY.md](COMPATIBILITY.md).

## Run from the checkout

`./start.sh` runs the program from the sources without a build and passes every argument on. On Windows
use `start.ps1` or `start.cmd`. `--no-env` removes the providers' credential variables first.

## Development

```sh
npx vitest run test/<module>     # the tests of one module
npx vitest run                   # all tests
npx tsc --noEmit                 # types
npx biome check .                # lint and format
npm test --workspace @notagent-lite/tui   # the renderer fork's own suite
```

`npm install` points Git at the hooks in `.githooks`. The `pre-commit` hook raises the patch version in
`package.json` and `package-lock.json` by one and adds both files to the commit. A commit that already
changes the version keeps it, so a minor or major release is set by hand. The hook skips the bump when
the two files have unstaged changes. `git commit --no-verify` skips it too.

```
src/             the agent (docs/ARCHITECTURE.md describes the modules and their layering)
packages/tui/    fork of @earendil-works/pi-tui 1.6.0, changes in PATCHES.md
test/            vitest suites, one directory per module
docs/spec/       specifications: chat look, context folding, hooks, goals, background tasks,
                 file changes of shell commands, experimental features
bench/token-diet/  the token benchmark behind the experimental features
docs/audit/      the audit of pi that the design rules come from
```

## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

## Credits

notagent-lite stands on the work of the **pi team**: Mario Zechner and the contributors to
[pi](https://github.com/earendil-works/pi), now at [Earendil](https://github.com/earendil-works). pi's
design, its extension API, its session format and its tool contracts are the base of this project.
notagent-lite uses pi's provider package `@earendil-works/pi-ai`, the agent core, the code mode and MCP
packages, and a fork of pi's terminal renderer `@earendil-works/pi-tui`. Thank you for building pi in the
open and under the MIT license.

Context folding, the hook system and the chat look are ports from
[notagent](https://github.com/notagentdev/notagent).
