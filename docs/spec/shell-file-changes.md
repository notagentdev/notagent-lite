# File changes of shell commands

A model often changes files with `sed`, a heredoc or a script instead of `edit` and `write`. The shell row then shows the files that changed while the command ran, with their diffs:

```
● Bash ($ python3 - <<'E')
  import re…
  done
  Updated src/a.ts +1 -1
   1 export const a = 1;
  -2 export const b = 2;
  +2 export const b = 3;
```

The command itself is cut after two lines. A diff is cut after 40 rows, and after 10 rows for a created or deleted file. ctrl+o shows all of it. When the command has a git step that can move the working tree, such as `git switch`, only the files are listed and ctrl+o shows the diffs. In code mode the rows appear under the nested `bash` or `powershell` call.

## Where the list comes from

The model does not report its changes, and it does not see the list. notagent-lite takes a snapshot of the working tree before and after the command and compares the two. A snapshot is a Git tree: `git add --all` and `git write-tree` with a private index and a private object directory below the system's temporary directory. The repository, its index and its locks are not touched. Clean filters such as Git LFS, hooks and the file system monitor are switched off for these calls. The private directory is removed when the process ends.

The result is stored in the `fileChanges` member of the shell result's `details`, so it is also in the session file and in RPC events.

| Member | Meaning |
| --- | --- |
| `files` | Up to 10 files with the absolute `path`, `status` (`created`, `deleted`, `modified`), `added` and `removed` line counts (absent for a binary file) and `diff`. |
| `moreFiles` | Changed files beyond the listed ones. |
| `gitStep` | The command has a git step that can move the working tree, such as `git switch` or `git stash`, so the changes may not be edits. |
| `shared` | Another shell command ran in the same repository at the same time. |

A diff is left out when it has more than 400 rows or 64 KB.

## Limits

- Only the Git repository that contains the working directory is covered. Ignored files and the content of submodules are not listed.
- A change that another program or an `edit` call makes while the command runs is listed too. Use the list to see what to review, not to enforce a rule.
- Background commands, and commands that move to the background, have no list. Commands that only read, such as `cat`, `rg` and `git status`, skip the snapshots.
- Print and JSON runs do not record changes.

## Time

The private index keeps the file times, so a snapshot reads only files that changed since the last one. Measured on an Apple silicon Mac: about 40 ms per snapshot for 810 tracked files and 0.24 s for 38,730. The first snapshot takes about 0.16 s and 0.5 s.

A command waits at most 1 s for the first snapshot, and its result at most 2 s for the second one and 2 s for the diffs. When a snapshot is late, the command runs without a list. After three late or failed snapshots in a row, the repository is left alone until the program is restarted. Escape ends the wait.

`"shellFileChanges": false` in `settings.json`, or the switch in `/settings`, turns the recording off.

## Prefer shell edits

`"shellEdits": true`, or "Prefer shell edits" in `/settings`, adds one rule to the system prompt: make small, mechanical file changes with a short shell command or script, and prefer `edit` for exact or multi-line replacements. It is off by default. The tool descriptions stay the same. A change applies after `/new` or `/reload`.

A shell edit that matches nothing or too much succeeds silently, where `edit` fails with a reason. Extensions and hooks that watch `edit` and `write` do not see it.
