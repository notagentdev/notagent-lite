# notagent-lite

A lightweight terminal coding agent in TypeScript, built for orchestration in a terminal multiplexer.
It is the small sibling of [notagent](https://github.com/notagentdev/notagent) and runs pi extensions.

notagent-lite keeps the core small: four default tools, one session file per conversation, no plugin
pile. Features that not every user needs, such as sub-agents, stay in extensions.

## What's new in 0.1.15

- **Pi 1.12.0.** The Pi libraries and terminal UI fork now track [Pi 1.12.0](https://github.com/earendil-works/pi/releases/tag/v1.12.0).
  The built-in catalog keeps all 1,687 previous entries and adds 177, including Gemini Helium
  and Cloudflare Clef 2. See [Quick start](#quick-start) for Google AI Ultra sign-in.
- **Model routing.** Chat, image and classifier models can share an ID on the same provider,
  including when a virtual router handles chat. Configure them separately in
  [`models.json`](COMPATIBILITY.md#pi-1120-baseline). Radius can recommend a default model
  and warns when billing switches from membership credits to pay-as-you-go.
- **MCP and code mode.** Scripts can start while servers connect. Calling a tool on a pending
  server waits for that server. The server list in the system prompt stays stable as tools arrive.
- **Terminal UI.** Rendering adapts to the cost of recent frames. Markdown links can open
  local files, and `@file` completion still attaches file contents to your prompt.

<details>
<summary>Changes in 0.1.14</summary>

- **Hook configuration.** If `ConfigChange` rejects a file change, the session keeps the last
  approved settings for that file through `/reload` and edits to other files. If a plugin hook
  file or manifest becomes unreadable, its last valid hooks stay active until you repair it
  or remove the source. Native `hooks.json` files accept comments and a UTF-8 byte order mark.
- **Skill hooks.** `FileChanged` recognizes paths in subdirectories. A skill starts watching
  its files as soon as you activate it. Simultaneous events run a skill hook marked `once`
  only once. If it fails, a later event can retry it.
- **Tool arguments.** `PostToolBatch` reports the arguments each tool used, including changes
  made by `updatedInput`. The session keeps the model's original call.
- **Output and timeouts.** Links to long hook outputs still point to the original files after
  `/reload`. Fractional timeouts round up to the next whole millisecond.

</details>

<details>
<summary>Changes in 0.1.13</summary>

- **Concurrent edits.** The local `edit` tool checks the file again just before saving. If another
  editor changed the contents, the tool reports a conflict. Read the file again before retrying.
  Session writes also detect external changes, even when the file size stays the same.
- **Session continuity.** `/reload` keeps queued messages and their attachments in the current session.
  Virtual model routers can resume branch-specific state containing `Map` and `BigInt` values.
- **Attachments.** The interactive editor counts references that resolve to the same path once.
  On POSIX, the CLI and the editor follow symbolic links before resolving `..`. You can include
  a literal `<file>` example alongside an explicit `@path` attachment in a new prompt.
- **MCP.** Multi-select forms preserve defaults and recognize choices containing commas.
  Unreadable images no longer block later requests, including when you resume an older session.
- **Hooks and terminal UI.** Toggling Claude Code hooks keeps project plugins local to the project.
  Extension dialogs pass full pasted text to the external editor. Files named `constructor`
  display as plain text in the transcript.

</details>

<details>
<summary>Changes in 0.1.12</summary>

This patch builds on 0.1.11 with 20 fixes for file writes, session recovery, long runs and integrations.

- If a prompt fails to save, the interactive editor restores the text and attachments so you can retry.
  The session picker lists readable sessions and reports files it had to skip.
- When a conversation outgrows the model's context window, the agent summarizes it in parts.
  Failed automatic attempts are spaced further apart. You can still run `/compact` immediately.
- If a hook settings file becomes unreadable during a session, its last valid hooks stay active.
  Other files can still reload. Hooks from active skills survive `/reload`.
- A bad provider entry in `models.json` produces a diagnostic that names the provider.
  The other providers still load. Concurrent MCP clients share a token refresh for the same server.

</details>

## Install

Node 22.19 or newer is required. The package is not yet published on npm. To install this build
from the branch based on 0.1.11, run the following commands.

```sh
git clone --branch restore/0.1.11 https://github.com/notagentdev/notagent-lite.git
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
notagent-lite -c                 # continue the last session in this directory
notagent-lite --list-models      # models of the providers you are signed in to
```

`/model` and `ctrl+p` switch the model. The last model you choose is saved as the default in
`~/.notagent-lite/agent/settings.json`, and the next new session starts with it. A resumed session keeps
the model it used. `--model` chooses a model for one run without saving it.

Sign in with `/login` in the interactive mode or with `notagent-lite auth`. API keys from the
environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and the other variables pi-ai reads) also work.
Credentials are stored in `~/.notagent-lite/agent/auth.json`.

The Pi 1.12.0 catalog includes Claude 5.6, GPT-6.3 Astra, Gemini Helium and Cloudflare Clef 2.
notagent-lite keeps older catalog entries including `o3` and `o3-pro` while filtering GPT models before GPT-6.
An entry in the catalog does not guarantee that the provider still serves it.
For the Google AI Ultra plan, configure your own Google Desktop OAuth client with
`NOTAGENT_GOOGLE_AI_ULTRA_CLIENT_ID` and `NOTAGENT_GOOGLE_AI_ULTRA_CLIENT_SECRET` before starting
the app, then use `/login`. Radius displays `(sub)` or `(payg)` alongside cost when the gateway reports
a credit pool. The app warns when a model moves from membership to pay-as-you-go credits.

After a sign-in to Anthropic or Amazon Bedrock, the default model is Claude Opus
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
right after `/login`. A `baseUrl` in `models.json` moves Ollama or LM Studio to another address.

## Features

- **Tools.** `read`, `write`, `edit` and a shell tool by default; `grep`, `find` and `ls` on request.
  The shell is bash. On Windows the agent uses Git Bash when Git for Windows is installed and gets
  `powershell` as a second tool for Windows-only tasks; without Git Bash it uses PowerShell 7 or Windows
  PowerShell 5.1. Set `shellPath` to choose another shell.
- **Files and images in a prompt.** `@path` in a message or on the command line attaches a file; `@"my dir/a.png"`
  quotes a path with spaces. An unquoted `@name` that names no file stays plain text. In the interactive mode an
  image can also be pasted. Images are made smaller (2000x2000 at most by default) and converted to a format that
  providers accept, the same as in `read`. `"images": { "autoResize": false }` keeps their size, and
  `"images": { "blockImages": true }` sends no image from the session to the model.
- **Shell deadlines and background tasks.** A shell command has a deadline (600 s by default). In the
  interactive and RPC modes a command that reaches it moves to the background instead of being killed,
  and `ctrl+b` moves the running command to the background by hand. The agent can also start a command
  in the background. When a task ends, the agent gets a notice and continues on its own. `task_list`,
  `task_output` and `task_stop` manage running tasks. See [background tasks](docs/spec/background-tasks.md).
- **Context folding.** The agent folds finished work into a summary it writes itself. The original stays
  in the session file and can be unfolded or read again. Folds go oldest first, so the prompt cache
  before a fold stays valid. Each fold lists the results behind it, so the agent can read one back by its
  id. If the agent ignores the reminder to fold, notagent-lite folds on its own (switch: `/settings`,
  "Automatic folding"). The footer shows the cache hit rate (`CHR`). See
  [context folding](docs/spec/context-folding.md).
- **Compaction.** When the context window fills up, the agent summarizes older messages and keeps
  recent ones in context. You can also use `/compact` after switching to a smaller model.
- **Session goals.** `/goal <objective>` starts work that continues across turns until the goal is done,
  stalls or reaches a budget. Three consecutive automatic turns without progress block the goal.
  Repeated replies can trigger this check. New text and checks on running tasks count as progress.
  Use `/goal resume` to continue. See [goals](docs/spec/goal.md).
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
  `~/.notagent-lite/agent/mcp.json` and manage them with `/mcp` or `notagent-lite mcp`.
  Code mode starts while indirect servers connect and waits when a script calls one.
  A server can ask you for input in a form or send you to a web page.
  In a multi-select form, enter the displayed labels.
  If a comma makes the selection ambiguous, the form asks for a JSON list. For example,
  `["Paris, Texas"]` selects one entry and `["Paris", "Texas"]` selects two.
- **Markdown links.** Open links to existing files in terminals with hyperlink support.
  Enable **Show link URLs** in `/settings` to see link targets as well.
- **Sessions.** An append-only JSONL tree in pi's format under `~/.notagent-lite/agent/sessions/`.
  `/resume`, `/tree` and `/fork` navigate it. `/fork` and `/tree` put the chosen prompt back into the editor with
  its images. A restored text attachment remains editable. To read the latest version from disk,
  remove the corresponding `<file>…</file>` block and keep the `@path` reference.
  Virtual models keep their router state on the selected branch across restarts,
  including nested `Map` and `BigInt` values. Extension state that cannot be saved without losing
  information, such as a function, stays in memory while the session is open.
  When opening a journal with trailing NUL bytes, the agent saves a private `.bak` copy beside the
  journal before removing the damaged tail. The recovery notice gives the backup path.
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
When a setting has the wrong type, the loader reports its path and keeps valid settings from the same file.

- `npmCommand` runs npm for packages through another command, such as `["mise", "exec", "node@24", "--", "npm"]`.
- `claudeHooks` chooses which hooks of a Claude Code installation run here too: `{"user": true}` for `~/.claude`,
  `{"project": true}` for `.claude` in a trusted project, `{"plugins": ["<directory>"]}` for plugins. Default: none.
- `disableAllHooks` turns off every hook.
- `markdown.showLinkUrls` prints link targets beside clickable Markdown links.
- `websocketConnectTimeoutMs` limits the time to open a WebSocket to a provider.
- `httpProxy` and `httpIdleTimeoutMs` from pi are accepted but have no effect yet.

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
- Only one process writes a session at a time. The local `write` tool checks file permissions before
  replacing a file atomically. For files with multiple hard links it writes in place so every name
  still points to the same file. This write is not atomic. A temporary copy holds the complete new
  content until the write succeeds.
- Project resources require trust.
- Sub-agents are not built in. The extension API is there, so an extension can add them.

The reasons are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Known limits of the extension surface are
in [COMPATIBILITY.md](COMPATIBILITY.md).

## Run from the checkout

`./start.sh` runs the program from the sources without a build and passes every argument on. On Windows
use `start.ps1` or `start.cmd`. `--no-env` removes the providers' credential variables first.

## Development

```sh
npm test -- test/<module>        # the tests of one module
npm test                         # agent tests for the current platform
npx tsc --noEmit                 # types
npx biome check .                # lint and format
npm test --workspace @notagent-lite/tui   # the renderer fork's own suite
```

The [CI workflow](.github/workflows/ci.yml) runs on Linux, macOS and Windows with Node 22 and 26.
Platform-specific tests run on their target OS. Install `fd` on your `PATH` to include the `@` file
suggestion tests. The [Linux clipboard tests](packages/tui/native/linux/README.md#testing) use an
isolated X11 server. The Windows clipboard test requires `PI_TEST_NATIVE_CLIPBOARD=1` because it
overwrites the system clipboard. Run it only on a test desktop.

`npm install` points Git at the hooks in `.githooks`. The `pre-commit` hook raises the patch version in
`package.json` and `package-lock.json` by one and adds both files to the commit. A commit that already
changes the version keeps it, so a minor or major release is set by hand. The hook skips the bump when
the two files have unstaged changes. `git commit --no-verify` skips it too.

```
src/             the agent (docs/ARCHITECTURE.md describes the modules and their layering)
packages/tui/    fork of @earendil-works/pi-tui 1.12.0, changes in PATCHES.md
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
