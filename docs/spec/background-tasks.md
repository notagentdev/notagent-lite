# Background shell tasks

The interactive and RPC modes support process-local tasks from the model's `bash` or
`powershell` tool. Each task has an ID, a label, a process tree and a log. The task manager
belongs to the active session generation.

## Starting and detaching

| Shell invocation | Deadline | Result |
| --- | --- | --- |
| Foreground, interactive or RPC | Defaults to 600 seconds, capped at 3,600 seconds | The normal shell result on exit. At the deadline the same process moves to the background and the tool returns its task ID and available output tail. |
| `run_in_background: true` | Defaults to 600 seconds, capped at 86,400 seconds | Returns the task ID while the command runs. A nonblank `description` is required. A deadline stops the task with status `timed_out`. |
| `run_in_background: true, disable_timeout: true` | No deadline | Returns the task ID while the command runs. |
| Foreground, print or JSON | Defaults to 600 seconds, capped at 3,600 seconds | The deadline stops the command. The shell declaration omits the background parameters. |

A supplied timeout must be positive and finite. Foreground commands get a fresh 600-second
background deadline at detachment. In the interactive editor, `app.tasks.detach` defaults to
Ctrl+B and detaches running foreground shell tool calls. Ctrl+B retains its editing behavior
when there are no foreground shell tool calls to detach. The footer counts running background
shells. A detached task continues after its initiating turn finishes or is interrupted.

## Observing and stopping

| Tool | Arguments | Result |
| --- | --- | --- |
| `task_list` | Optional `all`, optional `limit` (20 by default) | Lists running background tasks. `all: true` also includes finished background tasks from this session. |
| `task_output` | `task_id` | Immediately returns current status, a tail of up to 32 KiB or 2,000 lines, and the full log path. |
| `task_stop` | `task_id`, optional `reason` | Stops the task and returns its final status and output. A finished task is reported as it stands. |

Task tools are available in interactive and RPC modes and follow normal tool selection. A stopped
task uses status `killed`. On POSIX, stopping sends SIGTERM to the group and then SIGKILL after
150 ms. Windows uses the shell backend's process-tree termination, which requires a live root
process. Logs use the temporary directory and preserve the full interleaved stdout and stderr stream.

Completion produces one journaled `notagent-lite.task-finished` custom message with the task
ID, description, status, exit code where available, a tail of up to 3,000 bytes and the log path.
During a run, it enters the follow-up queue. If the session is idle, the normal queue drain starts
a turn, with already accepted user input taking priority. A task stopped through `task_stop`
reports through that tool result. Interactive chat renders compact rows for notices and task tools.
RPC publishes the notice through its existing message events.

## Lifetime

Session replacement, including `/new`, switching, forking and extension reload, stops tasks at
handover. Shutdown stops and joins the running tasks. These operations suppress completion notices
from the outgoing tasks. Opening an old session replays the journaled notices. Task IDs from that
session have no live task records. Logs remain available at their temporary paths until cleaned up.

Code mode can start and inspect tasks through the same tools. A detached shell call returns
`task_id`, `status`, `description`, capped `output` and the log path when available. A foreground
shell call that returns when the command ends keeps its existing structured result.

On POSIX the process group of a command ends with it. Processes that it left running, for example with `&` or `nohup`,
are stopped. The result then carries `descendants_stopped` and a line that names `run_in_background`, and the notice of a
background task carries the same note.
