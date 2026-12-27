# Hooks in Claude Code format

notagent-lite runs hooks written for Claude Code. The contract is the
[hook reference of Claude Code](https://code.claude.com/docs/en/hooks): its events, matchers, handler types, JSON
input, exit codes and JSON output. This page says where the hooks come from and what differs here. The older
[native format](hooks.md), an array of declarations, stays valid; both formats can run in one session.

## Where hooks are declared

| Place | When it is read |
| --- | --- |
| `~/.notagent-lite/agent/hooks.json` with `{"hooks": {"<event>": [...]}}` | always |
| the `hooks` key of `~/.notagent-lite/agent/settings.json` | always |
| `.notagent-lite/hooks.json` and the `hooks` key of `.notagent-lite/settings.json` | in a trusted project |
| the `hooks` field in the frontmatter of a skill | from the first use of the skill until the session ends |
| `settings.json` in `~/.claude` (or `CLAUDE_CONFIG_DIR`) | with `"claudeHooks": {"user": true}` |
| `.claude/settings.json` and `.claude/settings.local.json` | in a trusted project, with `"claudeHooks": {"project": true}` |
| plugin directories: `hooks/hooks.json` and the `hooks` of `.claude-plugin/plugin.json` | with `"claudeHooks": {"plugins": ["<directory>"]}` |

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [{ "type": "command", "command": "./check.sh", "if": "Bash(git push *)", "timeout": 10 }]
      }
    ]
  }
}
```

The files of Claude Code itself are off by default. Hooks there often report to a tool that watches Claude Code
sessions, and would report a notagent-lite session as one of them. "Hooks of Claude Code" in `/settings` turns the user
and the project files on together.

`"disableAllHooks": true` in a file of notagent-lite turns off every hook, in native format and of skills too. In a file
of Claude Code it turns off only the hooks from Claude Code files and plugins. `allowedHttpHookUrls` and
`httpHookAllowedEnvVars` work as in Claude Code. `/hooks` lists the active hooks. A changed file takes effect in the
running session, after the `ConfigChange` hooks agreed. This holds for hooks in Claude Code format and for
`disableAllHooks`. If a file cannot be read, for example because its JSON is broken, the session reports it and keeps the
hooks it has until the file is repaired.

## Events

| Event | Remarks |
| --- | --- |
| `SessionStart` | `source` is `startup`, `resume`, `fork`, `clear` or `compact` |
| `Setup` | with `--init-only`, or with `--init` or `--maintenance` in a print run |
| `InstructionsLoaded` | once for each context file, with `load_reason: "session_start"` |
| `UserPromptSubmit`, `UserPromptExpansion` | an expansion is a skill or a prompt template |
| `PreToolUse`, `PermissionRequest`, `PostToolUse`, `PostToolUseFailure`, `PostToolBatch` | see below |
| `Stop`, `StopFailure`, `Interrupt` | `Stop` hooks can continue a turn eight times in a row; `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` changes that |
| `MessageDisplay` | changes what is shown; the session keeps the original text |
| `Notification` | `permission_prompt`, `idle_prompt`, `elicitation_dialog`, `elicitation_url_dialog`, `elicitation_complete`, `elicitation_response` |
| `ConfigChange`, `FileChanged` | |
| `PreCompact`, `PostCompact` | |
| `PreModelSwitch`, `PostModelSwitch` | |
| `Elicitation`, `ElicitationResult` | an MCP server asks the user for input |
| `SessionEnd` | |

These events load without a warning but never occur, because notagent-lite does not have the feature behind them:
`PermissionDenied` (auto mode), `SubagentStart`, `SubagentStop`, `TeammateIdle`, `TaskCreated`, `TaskCompleted`,
`WorktreeCreate`, `WorktreeRemove`, `CwdChanged`, `DirectoryAdded` and `PreSkillShellCommand`. `/hooks` marks them.

## Handlers

All five types work: `command` (shell form, and exec form with `args`), `http`, `mcp_tool`, `prompt` and `agent`. `async`
and `asyncRewake` run a command in the background; `timeout` applies to `asyncRewake` but not to `async`. In a print or
JSON run, which ends after the turn, an `asyncRewake` hook runs like an ordinary one. `rewakeMessage` stands before the output of the hook that wakes the model, and
`rewakeSummary` tells the user about it. `prompt` and `agent` hooks send requests to the session's model unless they name
another one, so they cost tokens. An `agent` hook can read and search files but not change them.

Commands get `CLAUDE_PROJECT_DIR`, `CLAUDE_EFFORT`, `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA`, and on the events that
Claude Code names also `CLAUDE_ENV_FILE`. Shell commands of the model and `!` commands run with what hooks wrote to that
file. The PowerShell tool takes over plain assignments only.

## Tool names and fields

Hooks see the tools under the names and with the input and output fields of Claude Code: `bash` is `Bash`, `read` is
`Read`, `edit` is `Edit`, `write` is `Write`, `find` is `Glob` and `grep` is `Grep`. Matchers and `if` rules accept both
names. `updatedInput` and `updatedToolOutput` are translated back. MCP tools are called `mcp__<server>__<tool>` in both
programs. Other tools keep their own name and fields.

## Differences

- notagent-lite never asks for tool approval, so `permission_mode` is always `bypassPermissions`. `PermissionRequest`
  occurs when a hook answers `ask`. Without a user interface such a call is refused.
- `updatedPermissions` has no effect, since there are no permission rules.
- `permissionDecision: "defer"` refuses the call with a reason in a print or JSON run, because a run cannot be resumed
  at a tool call. In an interactive session it has no effect, as in Claude Code. An `ask` of another hook then applies.
- `holdsTools` has no effect: the turn always waits for its `UserPromptSubmit` hooks.
- In a print, JSON or RPC run, messages of hooks go to stderr. The JSON and RPC event streams do not change.

At a point where several mechanisms can refuse a tool call, extensions come first, then hooks in Claude Code format, then
hooks in native format.
