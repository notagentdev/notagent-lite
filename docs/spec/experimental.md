# Experimental features

`thenRun` and `packOutputs` are on by default; every other experimental feature is off. Open `/experimental` in interactive mode to see the ten switches and their on/off states. Move to a row to read its description and risk. Enter or Space toggles the row and saves the choice immediately.

Use `/new` to apply saved changes. A session keeps its feature selection through `/reload`. This lets you toggle a feature for future sessions while preserving the active session’s prompt cache. Resuming a session restores its saved feature selection. A session saved without a selection, such as one from an older version, resumes with every feature off. The footer shows `exp 3`, for example, when three features that are off by default are active, and omits the marker when none is.

## Settings and CLI

Set individual booleans in the `experimental` object in `settings.json`. Unknown members produce a warning on load and survive later saves. Known members require boolean values. Omitted members inherit from global settings, else use the default. A trusted project can override individual members. The selector saves a project-defined member in that project and other choices in global settings.

```json
{
  "experimental": {
    "compactPrompt": true,
    "unchangedReads": true
  }
}
```

Pass `--experimental compactPrompt,unchangedReads` to enable exactly those features for the process, including print and benchmark runs. An empty list (`--experimental=`) turns all ten off. The option takes precedence over both saved and resumed choices for this process and leaves settings files untouched. New sessions, including those created by `/new` and `/fork`, record the effective selection. Resume without the option to restore it. Overriding an existing session on resume applies only to that process. An unknown CLI name produces an error listing the accepted names.

## Features

| Name | What it does | Risk |
| --- | --- | --- |
| `compactPrompt` | Shortens large built-in prompts and guides the model to batch independent calls. | A model that ignores batching guidance can still take one request per file. |
| `unchangedReads` | Identifies the earlier full result by its path and requested range on repeated large reads. | The model must consult the earlier result for exact text. |
| `leanMutations` | Shortens successful large write and edit confirmations to the path and, for edits, the block count. | Small mutations keep their original cost and savings on large ones can be modest. |
| `shellPreview` | Shows the head and tail of long foreground shell logs and saves the full output. A failed save keeps the preview and includes the error. | A diagnostic in the omitted middle requires the full log. |
| `searchPreview` | Shows the first and last matches of wide grep, find and ls results and saves the full listing. | A match in the omitted middle can take another request to find. |
| `repeatBreaker` | Detects doom loops: the same call, or the same sequence of up to eight calls (such as read, edit, test), repeated back to back. From the third repetition it adds a reminder to the tool result, once per repetition, and escalates at five and eight. After twelve it blocks the next batch and requests one text-only reply explaining the blocker. | Legitimate polling, alone or as a short sequence such as wait then check, can stop before the result changes. |
| `pruneOutputs` | Replaces older large tool results after a fold or compaction with instructions for recovery. | Restoring and reading exact output can cost two extra requests. |
| `quietShell` | Adds a `quiet` parameter to the shell tools, and the system prompt asks the model to set it on commands whose output it does not need. A successful quiet foreground command returns only `ok`, with the line count and the path of the saved output when there was output. A failure returns the output as usual. | A model that marks a command quiet and then needs its output takes an extra request to read the file. |
| `thenRun` | Adds a `then_run` parameter to `edit` and `write`: a shell command that runs once the change succeeded. Its output comes back in the same result, which saves the request for a separate shell call. | A reply that contains an edit or write runs its tool calls one after another. |
| `packOutputs` | Replaces a tool result of 8,192 characters or more by its start and end once two requests carried it in full. The model reads the original with `context_fold`, action `read`, and the entry ID named in the result. | A result the model needs again takes an extra request. On Claude, thinking after the changed place can be dropped. |

`thenRun` runs the command as a call of the session's shell tool, so hooks, approvals and time limits apply to it. A failed change does not run it. A failed command leaves the change in place, and the result says so. [Packed results](context-folding.md#packed-results)

The simulator measurements include both savings and workloads where a switch increased token use or cost. [Measured workloads](../token-diet/measures.md)
