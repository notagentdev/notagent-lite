# better-pi

A minimal terminal coding agent in TypeScript. The binary is `bpi`.

better-pi is modelled on [pi](https://github.com/earendil-works/pi) 1.6.0 and written from scratch, with the
defects found in an audit of pi designed out (`docs/audit/`). It keeps what makes pi useful to build on:
pi's provider layer, pi's differential terminal rendering, and pi's extension interface — an extension
written for pi loads unchanged. From [notagent](https://notagent.dev) it takes context folding, the hook
system and the look of the chat.

## Status

Version 0.1.0. Built and tested on macOS with Node 26; the test suite needs no network and no API key.
Not yet verified on a real system:

- **Windows.** PowerShell support is implemented and tested against PowerShell 7 on macOS; shell
  detection, console signals and process-tree handling for Windows are tested only with an injected
  platform. No test has run on Windows.
- **A real model provider.** Every test drives the model through pi-ai's faux provider.

## Build and run

```sh
npm install
npm run build
node dist/cli.js            # interactive
node dist/cli.js -p "..."   # one-shot, prints the final answer
```

From the sources, without a build of the application: `npm run build --workspace @better-pi/tui` once,
then `node src/cli.ts`. Node 22.19 or newer.

API keys come from the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, … as in pi-ai) or from
`bpi auth` / `/login`; they are stored in `~/.bpi/agent/auth.json`.

## What it does

- **Tools**: `read`, `write`, `edit`, `bash` (default set) and `grep`, `find`, `ls`, with the same
  model-facing contract as pi's. On Windows the shell tool is `powershell` (PowerShell 7, else Windows
  PowerShell 5.1); set `shellPath` in the settings to choose another shell on any platform.
- **Run modes**, as in pi: interactive, print (`-p`), JSON event stream (`--mode json`), RPC over JSON
  lines (`--mode rpc`, pi's protocol).
- **Sessions**: an append-only JSONL tree in pi's format under `~/.bpi/agent/sessions/`; `-c` continues,
  `-r` / `/resume` picks one, `/tree` and `/fork` branch.
- **Context folding**: the model folds finished work into its own summary with the `context_fold` tool
  and can unfold it again. Setting `contextFolding` (default on). See `docs/spec/context-folding.md`.
- **Compaction** when the context window fills up, as in pi.
- **Hooks**: shell commands in `~/.bpi/agent/hooks.json` and, for trusted projects, `.bpi/hooks.json`,
  run at lifecycle events; `PreToolUse` and `UserPromptSubmit` can refuse. See `docs/spec/hooks.md`.
- **Extensions**: pi's extension API. Extensions are discovered in `~/.bpi/agent/extensions`,
  `.bpi/extensions` (trusted projects), the corresponding pi directories (`~/.pi/agent/extensions`,
  `.pi/extensions`), through `-e <path>` and through pi packages (`bpi install npm:…`). What is the same,
  what is adapted and what is absent: `COMPATIBILITY.md`.
- **Skills, prompt templates, `AGENTS.md`**: pi's formats; project files only for trusted projects.

Slash commands in the interactive mode: `/model`, `/thinking`, `/new`, `/resume`, `/fork`, `/tree`,
`/compact`, `/name`, `/session`, `/settings`, `/theme`, `/login`, `/logout`, `/hooks`, `/reload`, `/copy`,
`/hotkeys`, `/help`, `/quit`, plus the commands of extensions, skills and prompt templates. `!command`
runs a shell command, `!!command` runs one without adding it to the context.

## What is different from pi

The reasons are in `docs/ARCHITECTURE.md`; each decision names the audit findings it answers.

- The session file is the only transcript. The model's context is a deterministic projection of it;
  nothing is kept twice.
- One owner per run: a prompt can be aborted from the moment it is accepted, queued input has explicit
  states, and every started tool call gets exactly one result.
- The prompt prefix is kept byte-stable for the life of a session, and folding is built so that it does
  not cost prompt cache: folds go oldest first, never change anything before their start, are refused
  when they would leave a larger uncached tail than they save, and on Anthropic a cache breakpoint is
  pinned on the newest fold summary. The footer shows the cache hit rate (`CHR`).
- One shell backend per session for the model, for `!` commands, for RPC and for hooks.
- Files are replaced atomically; one process writes a session at a time.
- Project-local settings, extensions, hooks, skills, prompt templates and context files load only after
  the project was trusted (`--trust`, or the prompt in the interactive mode).
- No binary downloads: `grep` uses ripgrep when it is installed and a built-in search otherwise.
- Not in the core: MCP client, sub-agents, code mode, tool search, cache warming, HTML export, session
  sharing, telemetry, self-update. The extension API members around them are real registries, so an
  extension can supply the feature.

Known limits are listed where they apply: `COMPATIBILITY.md` for the extension surface,
`packages/tui/PATCHES.md` for the renderer fork. Two that matter in practice: on Windows a descendant of
a shell whose root process already exited cannot be terminated (no job object without native code), and
an extension that writes to file descriptor 1 directly can corrupt the output of the JSON and RPC modes.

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
npm test --workspace @better-pi/tui   # the renderer fork's own suite (Node test runner)
```

## Licence

MIT. See `LICENSE` and `NOTICE` (pi, © 2025 Mario Zechner, MIT; notagent, MIT).
