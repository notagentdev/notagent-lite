# Chat UI specification: notagent's look, rebuilt on pi-tui

Status: analysis deliverable A5. Source of truth: [notagent](https://github.com/notagentdev/notagent) 0.1.81
(notagent v0.1.81, Rust). Every statement here comes from the Rust sources and the tests that
pin their output. A few details were also checked against the release binary
(`target/release/notagent`, run once in a pseudo-terminal at 80×30 with a throw-away `HOME`);
those are marked **[observed]**. Anything that could not be determined exactly is marked
**UNVERIFIED**.

All paths in `file:line` references are relative to `crates/` of the notagent repository unless
stated otherwise. `na/` stands for `crates/notagent/src/`, `tui/` for `crates/notagent-tui/src/`.

---

## 0. Conventions used in this document

* `W` is the width passed to `render(width)`.
* A **frame** is shown in a fenced block. Each line in the block is one rendered line. Trailing
  padding spaces are **not** drawn, but every line a component returns is padded with spaces to
  exactly `W` columns unless the text says otherwise (all notagent components use pi-style `Text`,
  `Box`, `Markdown` and `TruncatedText`, which pad to `W`). A blank line in a frame is a row of
  spaces (or `""`).
* `fg(key, s)` means: `<foreground sequence of theme key>` + `s` + `ESC[39m`. **It does not
  re-open an outer colour after an inner reset** (`na/modes/interactive/theme/theme.rs:972-975`).
  `bg(key, s)` is `<background sequence>` + `s` + `ESC[49m` (`theme.rs:978-981`).
* `bold(s)`, `italic(s)`, `underline(s)`, `inverse(s)`, `strikethrough(s)` use chalk semantics:
  open code, text, close code (`22`, `23`, `24`, `27`, `29`); any nested close code inside `s` is
  followed by the open code again, and each `\n`-separated line is wrapped separately
  (`theme.rs:820-862`).
* Colour keys are theme keys (section 13). "default fg" means no colour is set (terminal default
  foreground).
* **Block style.** notagent has three block styles: `standard`, `badge` and `dot`. **`dot` is the
  default** (`na/core/settings_manager.rs:1123-1130`, `1907-1912`; README "Tool display": "Dot is
  the default"). This specification describes **only the dot style**, which is what a fresh
  notagent shows. `BlockStyle::is_compact()` is true for `badge` and `dot`; wherever the Rust code
  branches on "compact/badge style", the dot style takes the compact branch.
* **Output padding.** Setting `outputPad`, default `1` (`settings_manager.rs:1739-1744`). All
  examples use `1`.
* **Key texts** that appear in hints come from the key bindings and are rendered lower-case with
  `+` between parts and `/` between alternatives (`na/modes/interactive/components/keybinding_hints.rs:29-41`).
  Defaults: expand toggle `app.tools.expand` = `ctrl+o`; interrupt `app.interrupt` = `escape`;
  select-cancel `tui.select.cancel` = `escape/ctrl+c`; dequeue `app.message.dequeue` = `alt+up`
  (displayed capitalised as `Alt+Up`, and as `Option+Up` on macOS because `alt` is shown as
  `option` there, `keybinding_hints.rs:12-17`).

### 0.1 Glyphs (exact code points)

| Glyph | Code point | Where |
|---|---|---|
| `●` | U+25CF BLACK CIRCLE | status dot of every tool / explore / bash / message block; goal badge |
| `⠿` | U+283F BRAILLE PATTERN DOTS-123456 | assistant answer marker |
| `❯` | U+276F HEAVY RIGHT-POINTING ANGLE QUOTATION MARK ORNAMENT | user message marker; editor prompt |
| `*` | U+002A | thinking heading marker; working/compaction status prefix |
| `─` | U+2500 | editor borders, bash-mode borders (non-dot), header card, tables, `hr` |
| `│` | U+2502 | header card sides, blockquote border, table cell separators |
| `╭ ╮ ╰ ╯` | U+256D, U+256E, U+2570, U+256F | startup header card corners |
| `┌ ┐ └ ┘ ├ ┤ ┬ ┴ ┼` | U+250C, U+2510, U+2514, U+2518, U+251C, U+2524, U+252C, U+2534, U+253C | markdown tables |
| `→` | U+2192 | compaction token counts (`12,345 → 3,456`) |
| `↑` `↓` | U+2191, U+2193 | footer input/output tokens; editor scroll indicators |
| `↳` | U+21B3 | queued-messages hint |
| `•` | U+2022 | footer separators |
| `·` | U+00B7 | goal badge separators |
| `…` | U+2026 | startup header truncation ellipsis |
| `...` | three U+002E | every other truncation ellipsis, `Working...`, hints |
| `⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏` | U+280B, U+2819, U+2839, U+2838, U+283C, U+2834, U+2826, U+2827, U+2807, U+280F | default `Loader` spinner frames (80 ms). **Not shown in the default chat** (status indicators shimmer instead, section 5) |

---

## 1. Overall layout

### 1.1 Render mode

Two renderer modes exist; **`regular` is the default** (`settings_manager.rs:1625-1630`):

* **regular** (main screen, default): the whole UI is one vertical stack written to the normal
  screen. The transcript grows upward into the terminal's native scrollback. Between rebuilds only
  the bottom part of the stack is live. A running dot that has scrolled away keeps its last phase.
* **fullscreen** (alternate screen, opt-in): the transcript is a `ScrollView` that takes all
  remaining height (`grow 1`, `follow_end: true`), the dock below is fixed
  (`na/modes/interactive/interactive_mode.rs:1556-1613`). Scrollbar `auto`, thumb painted with
  `bg(scrollbarThumb, " ")`.

The notagent-lite owner adopted Codex's regular-mode scrollback rebuild. A replay keeps the newest
transcript rows and adds a dim notice when it omits earlier history. The notice counts toward the
cap, and the cut preserves whole inline images. The default is 1,000 rows in VS Code and other
terminals, with overrides of 3,500 for WezTerm, 9,001 for Windows Terminal and 10,000 for Alacritty.
Set `terminal.resizeReflowMaxRows` to a non-negative integer to override detection. Zero replays
every transcript row. Fullscreen mode can display the entire saved session.

The first loaded replay starts at the current cursor. In-app session changes, conversation branch
switches, and forced document replays clear the visible screen and scrollback, including output from
before launch, before writing the tail. During a resize, regular mode keeps painting the visible rows
at the current size. It rebuilds the scrollback after 75 ms without a size change.

Edits to rows already in native scrollback repaint only the visible viewport. A change earns a
repair only when its transcript element was still running when the changed rows were last painted;
the edit that settles the element counts. Once that element has settled, regular mode rebuilds once
if its scrollback still differs from the final output. Rows that were already final (the startup
header, a finished tool that refreshes itself) stay as they are until the next rebuild.

The notagent-lite owner chose focus reporting for both render modes. Enable it while the
interactive renderer owns the terminal. Consume focus events before dispatching input, and disable
reporting at teardown and before suspending or handing the terminal to another program. Notifications
use this focus state by default.

The notagent-lite owner chose the terminal title `<session name> · <directory name>`. Use the same
name as the footer, including the first-prompt fallback while generation is pending, and use
`notagent-lite` until there is a name. While an agent run is active, prefix the title with `◐ ` and
`◑ ` on alternating seconds. An extension title overrides the whole title. Sanitize titles and
write them outside synchronized render frames. Restore the terminal's saved title when releasing
the terminal.

### 1.2 Region order (top to bottom)

Defined in `interactive_mode.rs:1615-1628` (regular) and `1571-1582` (fullscreen dock):

| # | Region | Content when idle | Notes |
|---|---|---|---|
| 1 | **document**: header | Spacer(1), startup card (8 rows), Spacer(1) | omitted (an empty `Text`) when `quietStartup` is set (`interactive_mode.rs:1634-1659`) |
| 1a | document: notices / loaded resources | `[Context]`, `[Skills]`, … listing, each section followed by Spacer(1) | not needed for notagent-lite beyond what it actually loads (section 4.16) |
| 1b | document: **transcript** (chat container) | messages, tool blocks, notices | everything in section 4 |
| 2 | pending messages | empty | queued steering / follow-up lines; deferred `!` commands (section 8) |
| 3 | **status** | `IdleStatus`: **2 rows of spaces** | working indicator: blank row + `* Working...` (section 5). Always exactly 2 rows tall while idle or working, so the editor does not jump |
| 4 | todo panel | empty | notagent feature; notagent-lite: leave out or empty |
| 5 | widgets above editor | empty | extension widgets |
| 6 | **editor** | 3 rows: border, prompt row, border | section 6 |
| 7 | widgets below editor | empty | |
| 8 | **footer** | 1 row (stats + model) | plus an optional location row with the session name and the goal (section 7) |
| 9 | subagent panel | empty | notagent feature |

There are **no separators** between regions other than what each region renders itself. The
editor borders are the only horizontal rules of the chrome.

[observed] Idle screen at 80×30 with no model configured (rows 24-29; rows 1-23 are the header,
a notice and a warning):

```
(row 24: 80 spaces)                                  <- IdleStatus row 1
(row 25: 80 spaces)                                  <- IdleStatus row 2
────────────────────────────────────────────────────────────────────────────────   fg(borderMuted)
❯ █                                                  <- "❯" fg(muted), then " ", then inverse-video space (cursor)
────────────────────────────────────────────────────────────────────────────────   fg(borderMuted)
  manual 0.0%/0                                                        unknown
```

### 1.3 Vertical spacing inside the transcript

Every transcript element brings its own **leading** blank row; nothing adds trailing blank rows.
The rules (from `na/modes/interactive/interactive_mode/replay.rs:196-329`,
`interactive_mode/events.rs`, and each component):

| Element | Leading blank rows |
|---|---|
| user message | 1 (a `Spacer(1)` added by the chat **only if the chat already has children**) |
| assistant message | 1 (internal leading spacer, only if the message has visible text or thinking) |
| tool block (`ToolExecutionComponent`) | 1 (internal `Spacer(1)`) |
| explore block | 1 (first rendered line is `""`) |
| bash-mode block | 1 (internal `Spacer(1)`) |
| compaction / branch summary | 1 (`Spacer(1)` added by the chat) |
| custom message | 1 (internal `Spacer(1)`) |
| status notice / error / warning text | 1 (`Spacer(1)` added together with the text) |
| compaction-in-progress indicator (in chat) | 1 (`Spacer(1)`) + the indicator's own blank first row |

So consecutive elements are always separated by exactly one blank row.

---

## 2. Rendering primitives (behaviour that every element relies on)

These are notagent-tui components; pi-tui has the same-named components with the same semantics
unless noted.

* **Text(text, paddingX, paddingY)** (`tui/components/text.rs`): tabs → 3 spaces; word-wrap with
  ANSI preservation at `W - 2·paddingX`; each line = `padX` spaces + line + `padX` spaces, padded
  with spaces to `W`; `paddingY` blank rows above and below. Text that is empty or whitespace only
  renders **0 rows**.
* **Box(paddingX, paddingY, bgFn?)** (`tui/components/box_component.rs`): children render at
  `max(1, W - 2·paddingX)`; each child line is prefixed with `paddingX` spaces and padded to `W`;
  `bgFn` (if any) is applied to the full padded line; `paddingY` padded rows above/below. A Box
  with no children or only empty children renders 0 rows.
* **TruncatedText(text, padX, padY)**: first line only, truncated with `...` to `W - 2·padX`,
  padded to `W`.
* **Spacer(n)**: `n` rows of `""`.
* **Markdown(text, padX, padY, theme, defaultStyle)**: section 9. Every output line is padded to `W`.
* **wrap**: word wrap; words longer than the width are broken; ANSI state is carried across the
  break (pi `wrapTextWithAnsi`).

### 2.1 Message marker (`na/modes/interactive/components/message_marker.rs:15-41`)

Used by user and assistant messages. With `outputPad = p`:

* `left = max(p + 1, 2)` clamped to `W - 1`; `right = min(p, W - left - 1)`.
* The Markdown is rendered at width `W - left - right` (`W - 3` for `p = 1`).
* The **first** rendered line gets `fg(text, MARKER)` + `left - 1` spaces; every other line gets
  `left` spaces. Every line gets `right` trailing spaces.
* Result for `p = 1`: marker in column 0, text from column 2, one column reserved on the right.

### 2.2 Dot heading (`na/modes/interactive/components/status_marker.rs:12-24`)

`heading(label, state)` = `dot(state)` + `" "` + `bold(displayName(label))`.

* `displayName(name)`: the tool name with its first character upper-cased, nothing else changed
  (underscores stay: `context_fold` → `Context_fold`). Special case: `patch_minified`,
  `multi_patch_minified` → `Patch` (`na/core/tools/render_utils.rs:131-143`).
* The label is **bold in the default foreground** (no colour).
* `dot(state)`:

| State | Glyph | Colour | Animation |
|---|---|---|---|
| Queued (row exists, execution not started) | `●` | `dim` | static |
| Running (execution started, no final result; partial results do not count) | `●` | `dim` | **blinks** (section 5.4) |
| Success (final result, not error) | `●` | `success` | static |
| Error (final result with `isError`, cancellation, abort) | `●` | `error` | static |

* The same "badge" for message blocks (`compaction`, `branch`, `skill`, custom types) is
  `fg(dim, "●") + " " + bold(displayName(label))` — always the static dim dot
  (`theme.rs:406-413`).

### 2.3 Dot body column

Every row of a dot block after its heading row starts with **2 spaces** (column 2), so content
aligns under the first letter of the label. Pinned by the test
`every_tool_uses_the_left_margin_and_the_same_dot_body_column`
(`crates/notagent/tests/dot_display.rs`): the first non-blank row starts with `"● "`, all following
non-blank rows start with `"  "`. Tool blocks get **no outer indent** in the dot style
(`na/modes/interactive/components.rs:53-91`: inset 0; over-long lines are cut to `W`).

### 2.4 Tool header row with call text ("badge call header")

`na/modes/interactive/components/tool_execution.rs:40-145`. The heading and the first line of the
tool's call text share one row:

```
● Name (call text first line) suffix
  call text line 2
  call text line 3
```

* `overhead = width(heading) + 3 + (suffix ? 1 + width(suffix) : 0)` (the 3 is the space after the
  heading plus the two parentheses).
* If `W - overhead > 0`: the call text is rendered at `callWidth = W - overhead`; its first line,
  with trailing spaces trimmed, goes into the parentheses: `heading + " " + fg(dim,"(") + first +
  fg(dim,")") + (" " + suffix)`. The remaining call lines (still rendered at `callWidth`) follow,
  each prefixed with 2 spaces and cut to `W - 2` columns (blank lines stay blank).
* If the call text is empty, or `W - overhead <= 0`: the heading alone on its row (cut to `W`),
  then the call lines rendered at `W - 2` with the 2-space prefix, then the suffix on its own row
  with the 2-space prefix.
* If the tool has **no call renderer** (dot style), the **result** text is hoisted instead and
  **no parentheses** are drawn: `heading + " " + first result line`.
* The **result** component (when the call text occupies the header) is a separate child inside a
  Box with paddingX 2 (so it wraps at `W - 4`, column 2).
* If the tool block is expanded and has non-blank text output, a last row is added:
  `  ` + `fg(muted, "(ctrl+o to collapse)")` (Text with paddingX 2) (`tool_execution.rs:761-777`).
* Images in results: a Spacer(1) then the image inset by 2 columns (`tool_execution.rs:836-882`).

---

## 3. Startup header

`na/modes/interactive/components/startup_header.rs:49-111`; inserted between two Spacer(1)
(`interactive_mode.rs:1650-1653`).

* Card rows: title, help, empty, `Directory:`, `Git:`, `Model:`.
* `contentWidth = max visible width of the six content strings`;
  `renderedWidth = min(W, 80, contentWidth + 6)`; `cardWidth = renderedWidth - 2`.
* Top: `" " + fg(text,"╭") + fg(text, "─" × (cardWidth-2)) + fg(text,"╮") + " "`.
* Body: `" " + fg(text,"│") + " " + content (truncated with "…" to cardWidth-4, then padded with
  spaces to cardWidth-4) + " " + fg(text,"│") + " "`.
* Bottom like top with `╰` / `╯`.
* `W < 8`: a single row, the title truncated to `W` without ellipsis.
* Content strings:
  * title: `fg(text,"Welcome to ")` + `bold(fg(accent,"notagent"))` + `fg(dim," v0.1.81")`
    (notagent-lite: own name and version in the same slots).
  * help: `fg(text,"Send ")` + `bold(fg(accent,"/help"))` + `fg(muted," for help information.")`
  * field: `bold(fg(muted, label))` + `" "` + `fg(colour, value)`; Directory value colour `text`,
    Git and Model value colour `accent`.
  * Directory value = the raw cwd (no `~` substitution in this component). Git value = branch or
    `not a repository`. Model value = `provider/id` or `not set, use /model to select`.

Example, `W = 80`, cwd `~/projects/demo` (given literally), branch `main`, model
`anthropic/claude-sonnet-4-5` (card width 40):

```

 ╭────────────────────────────────────╮
 │ Welcome to notagent v0.1.81        │
 │ Send /help for help information.   │
 │                                    │
 │ Directory: ~/projects/demo         │
 │ Git: main                          │
 │ Model: anthropic/claude-sonnet-4-5 │
 ╰────────────────────────────────────╯

```

Each card row ends with one space after the right border (40 columns), then is padded to `W`.

---

## 4. Transcript elements

### 4.1 User message

`na/modes/interactive/components/user_message.rs:62-130`.

* Box(paddingX 0, paddingY **0** in dot style, bg = `bg(userMessageBg, …)`), containing a message
  marker (2.1) with marker `❯` and `outputPad`, around a Markdown with default text style
  `color = userMessageText`, options `preserveOrderedListMarkers: true`,
  `preserveBackslashEscapes: true` (the user's own list markers `*`, `+`, `-`, `3)` and backslash
  escapes stay as typed).
* The marker `❯` is `fg(text)`; it is outside the Markdown, so `# Heading` still renders as a heading.
* Every row, including padding, carries the `userMessageBg` background across the full width `W`.
* OSC 133 semantic-prompt markers: first row is prefixed with `ESC]133;A BEL`; the last row is
  prefixed with `ESC]133;B BEL ESC]133;C BEL`; a single-row message gets all three, in that order,
  at its start. (Invisible; optional for notagent-lite but cheap to copy.)

Frame, `W = 40`, text `fix the failing test` (one row; the `userMessageBg` background covers
all 40 columns, including the trailing padding):

```
❯ fix the failing test
```

Wrapped, `W = 16`, `alpha beta gamma delta epsilon` (pinned by
`user_markers_align_wrapped_text_and_preserve_markdown_structure`, `tests/user_message.rs`):

```
❯ alpha beta
  gamma delta
  epsilon
```

(all three rows on `userMessageBg`, 16 columns wide).

### 4.2 Assistant message (text)

`na/modes/interactive/components/assistant_message.rs:447-729`.

Structure (content blocks rendered in order):

1. Spacer(1) if the message has any non-blank text or thinking.
2. Each non-blank **text** block: message marker with marker `⠿` (U+283F) in `fg(text)` around
   `Markdown(text.trim(), 0, 0, markdownTheme, defaultStyle = none)`. When streaming in regular
   mode and the block continues a paragraph already written to scrollback, the marker is a space
   instead (so `⠿` appears once per answer block).
3. **Thinking** runs (4.3).
4. Stop-reason notices (4.12).

No background. Text colour: default fg (Markdown has no default colour for the assistant).

Frame, `W = 16` (pinned by `answer_markers_keep_wrapped_text_aligned_without_moving_the_thought_star`):

```

⠿ alpha beta
  gamma delta
  epsilon
```

Assistant text that is exactly a JSON object/array (after trim, starts with `{` or `[`, and parses;
while streaming, a parse error at EOF is accepted) is re-rendered as a fenced ` ```json ` block
pretty-printed with 2-space indentation (`markdown_transform.rs:66-140`).

### 4.3 Thinking blocks

`assistant_message.rs:519-674`. Consecutive thinking blocks form one **run**; empty ones are
skipped; the run's texts are joined with `\n\n`.

Dot style (compact branch):

* If `hideThinkingBlock` is on, the run is **dropped entirely** (no label).
* If the run is not the first content block, a Spacer(1) precedes it.
* Heading row (TruncatedText, truncated with `...` to `W`, never wraps — pinned by
  `a_collapsed_thought_uses_one_line_even_in_a_narrow_terminal`):
  * `fg(muted,"*")` + `" "` + `fg(muted, running ? "Thinking" : "Thought")`
  * duration, if any: `" "` + `fg(dim,"(")` + `fg(thinkingText, D)` + `fg(dim,")")`
    * running: elapsed since the first non-blank thinking delta, only once ≥ 1 s (`1s`, `1m 5s`,
      section 5.3 format);
    * finished and this is the last thinking run of the message: frozen duration, `523ms` below one
      second, otherwise `4s` / `1m 5s`;
    * replayed messages (loaded from a session) have no duration.
  * when not running: `fg(dim, " (ctrl+o to expand)")` or `fg(dim, " (ctrl+o to collapse)")`.
* Expanded: the thinking text follows as `Markdown(text, paddingX 2, 0)` with default style
  `color = thinkingText, italic`. So thinking text starts in column 2.
* After the run, a Spacer(1) if any visible text/thinking follows in the same message.
* "Running" means: thinking has started and neither non-blank text nor a tool call has followed
  it yet, and the message is still streaming. The heading timer redraws once per second.

Frames (pinned by `badge_style_collapses_thinking_behind_a_muted_heading`,
`badge_style_expand_toggle_reveals_the_thinking_text`,
`badge_style_thinking_timer_runs_while_streaming_and_freezes_on_text`; compact branch is shared by
dot):

Streaming, 3 s in:

```

* Thinking (3s)
```

Finished, collapsed, followed by an answer:

```

* Thought (4s) (ctrl+o to expand)

⠿ The test fails because …
```

Expanded:

```

* Thought (4s) (ctrl+o to collapse)
  I should first read the test file and
  check what the assertion expects.

⠿ The test fails because …
```

(thinking text italic, `thinkingText`).

### 4.4 Tool blocks: common rules (dot style)

`na/modes/interactive/components/tool_execution.rs:592-887`, `955-992`.

* Layout: `Spacer(1)`, then the header row (2.4), then the result body (inset 2), then the
  expanded-collapse hint, then images.
* No background, no padding rows, no outer indent.
* Header state dot from 2.2. Running = after `ToolExecutionStart`; partial results keep it running.
* **When a row appears**: a tool row is created when the streamed assistant message first mentions
  the call, **except** `bash`, `write` (and notagent's minified patch tools), which are created only
  at `ToolExecutionStart` with complete arguments (`events.rs:128-160`). `read`, `grep`, `find`,
  `ls` never get a tool row; they go into the explore block (4.9).
* A run that ends while rows are still pending settles them as errors with result text
  `The run ended without a result` (`events.rs:582-601`). An aborted/failed assistant message
  settles its pending rows with result text `Operation aborted`, `Aborted after N retry attempt(s)`
  or the error message (`events.rs:192-207`).
* Badge suffix (`tool_execution.rs:348-379`):
  * `write` / edit: diff counts `fg(toolDiffAdded,"+A")` and `fg(toolDiffRemoved,"-R")` joined by
    one space; a zero count is omitted (`write` of new content: `+N` only).
  * foreground `bash` while running and started: `fg(muted, "[E / T]")` (5.3 format for `E`,
    timeout `T`), e.g. `[0s / 10m]`, `[2s / 10m]`. Disappears with the final result.
* Generic tool with no definition at all (dot): header `● Name` + first output line hoisted (no
  parentheses), further output lines at column 2 in `toolOutput`; when expanded and the arguments
  are a non-empty object, a blank row and the pretty-printed argument JSON follow at column 2
  (`tool_execution.rs:778-824`).
* The three goal tools use the shared `Goal` title and show the action in the call line. See [Session goals](#session-goals).
* Tool with a definition but no call renderer: same hoisting of the first result line.
* Text results of definitions using the plain text renderer drop a visibly empty first line in
  dot style (`na/core/tools/tool_definition.rs`, `render_text_result`).

### 4.5 `bash` tool

`na/core/tools/bash.rs:1106-1372` (render), `1426-1493`.

Call text (`bash.rs:1220-1239`): `fg(toolTitle, bold("$ "))` + the command highlighted as
`bash` (multi-line commands give multiple call lines). Empty command: `fg(toolOutput, "...")`.
Wrong type: `fg(error, "[invalid arg]")`. Timeout text: `args.timeout` seconds (positive) else the
default (notagent: 600 s); formatted `Ns` below 60, `Nm` when divisible by 60, else `Nm Ss`.

Result body (all lines `fg(toolOutput)`, output trimmed):

* Collapsed: the **last 5 visual lines** (wrapped at the body width). If lines were skipped, a
  hint row comes first: `fg(muted,"... (N earlier lines,")` + `" "` + `fg(dim,"ctrl+o")` +
  `fg(muted," to expand")` + `fg(muted,")")`, truncated to the width with `...`.
* Expanded: all lines.
* Truncation warning (tool-side truncation): `fg(warning, "[" + parts.join(". ") + "]")` with parts
  `Full output: <path>` and `Truncated: showing X of Y lines` or
  `Truncated: X lines shown (50.0KB limit)` (size: `NB`, `N.NKB`, `N.NMB`).
* Timing row `fg(muted, "(D)")`: while partial only once ≥ 1 s (`(3s)`); final: `(850ms)` below 1 s,
  else `(4s)`, `(1m 5s)`.
* No blank rows between header, output, warning and timing in dot style.

Frames, `W = 60`:

Queued (row exists, not started):

```

● Bash ($ npm test)
```
(dot `dim`, static)

Running, 3 s, two lines so far:

```

● Bash ($ npm test) [3s / 10m]
  > demo@1.0.0 test
  > vitest run
  (3s)
```
(dot `dim`, blinking; `[3s / 10m]` muted; output `toolOutput`; `(3s)` muted)

Finished successfully, 42 output lines, collapsed:

```

● Bash ($ npm test)
  ... (37 earlier lines, ctrl+o to expand)
   Test Files  4 passed (4)
        Tests  31 passed (31)
     Start at  10:02:11
     Duration  1.84s
  Done.
  (4s)
```
(dot `success`)

Same, expanded:

```

● Bash ($ npm test)
  <all 42 lines>
  (4s)
  (ctrl+o to collapse)
```

Failed (non-zero exit is reported by the tool as an error result): same layout, dot `error`;
the output text keeps `toolOutput` (no red text).

A background bash call (`run_in_background: true`) gets **no** transcript row in notagent.

### 4.6 `write` tool

`na/core/tools/write.rs:263-381`.

* Call text first line: the path, `~`-shortened, `fg(toolOutput)` in dot style, wrapped in an
  OSC 8 `file://` hyperlink when the terminal supports hyperlinks. Missing path:
  `fg(error,"[invalid arg]")`; empty: `fg(toolOutput,"...")`.
* Then, directly below (no blank row), the content as **added diff rows**: up to 10 lines
  collapsed, all when expanded. Trailing empty lines are dropped. Each row is
  `washedAddedRow(lineNumber right-aligned to the width of the total line count, content)` (10.3):
  `+1 a = 1`. Content is syntax-highlighted by the file extension (section 9.3); unknown extension:
  `fg(toolOutput)`.
* If more lines exist: `fg(muted,"... (N more lines, T total,")` + `" "` + `fg(dim,"ctrl+o")` +
  `fg(muted," to expand")` + `fg(muted,")")`.
* Last call row: `fg(muted, "Added T lines")` (`Added 1 line` for one).
* Result: nothing on success. On error: a blank row, then the error text in `fg(error)`.
* Suffix: `+T`.

Frame (pinned by `a_written_file_previews_as_an_added_lines_diff`,
`mutation_badges_put_diff_counts_after_the_file_name`):

```

● Write (/tmp/sample.py) +2
  +1 a = 1
  +2 b = 2
  Added 2 lines
```

(`+1`, `+2` in `toolDiffAdded`; both rows washed with `toolDiffAddedBg`; `+2` suffix
`toolDiffAdded`; `Added 2 lines` muted.)

**notagent-lite addition.** With the experiment `thenRun`, a `write` or `edit` call that has a `then_run`
command shows `$ command` below its diff, then the output of the command as in the `bash` block (4.5). A
failed change shows no command, because it did not run.

### 4.7 `edit` tool (notagent `patch`)

`na/core/tools/edit.rs:327-468`, `519-648`. notagent's tool is called `patch` and is displayed as
`Patch`; notagent-lite's tool is called `edit` and is displayed `Edit` by the display-name rule (2.2).

* Call text first line: the path (as for `write`).
* Once the arguments are complete, a diff **preview** is computed from the file on disk
  (context radius 4 lines, section 10.1) and shown directly under the header (no blank row), the
  whole diff, **never truncated**, regardless of expand state. If the preview fails (e.g. the old
  text is not found), the error text is shown in `fg(error)` instead.
* When the result arrives with a diff different from the preview, the preview is replaced by the
  result diff. A result error that differs from the preview error is shown below as a Text with
  paddingX 1 inside the 2-column inset (column 3), `fg(error)`.
* Suffix `+A -R` from a line diff of old vs new text.

Frame for a 12-line file (line-number width 2, see 10.1). The diff rows are
` 10 fn main() {`, `-11     let x = 1;`, `+11     let x = 2;`, ` 12 }`, each placed after the
2-column body inset:

```

● Edit (src/main.rs) +1 -1
   10 fn main() {
  -11     let x = 1;
  +11     let x = 2;
   12 }
```

Colours: context rows `fg(toolDiffContext, " 10")` + `" "` + highlighted code; removed row washed
`toolDiffRemovedBg`, `-11` in `toolDiffRemoved`; added row washed `toolDiffAddedBg`, `+11` in
`toolDiffAdded`; the changed token `2` (and `1`) gets the stronger emphasis wash (10.2).

Preview failure:

```

● Edit (src/main.rs)
  Could not find the exact text in src/main.rs. …
```

(error text in `error`; dot `error` once the result arrives.)

### 4.8 Diff body width quirk

Call-text continuation rows are rendered at `callWidth = W - overhead` (2.4) and then cut to
`W - 2`. Washed diff rows are padded with spaces **while the wash is still active**
(`na/modes/interactive/components/diff.rs:310-316`), so the wash covers columns
`2 … 2 + callWidth - 1` — it stops `overhead - 2` columns before the right edge, not at `W`.

### 4.9 Explore block (`read`, `grep`, `find`, `ls`)

`na/modes/interactive/components/explore_block.rs:1-461` (dot rendering `252-346`).

All read-only tools are grouped: consecutive calls go into **one** block; any other tool row, any
non-tool message, visible assistant text, or the end of the run closes the block
(`events.rs:530-575`, `640-677`). One row per tool call id.

Entry text (`explore_block.rs:61-160`), one line each (multi-line patterns collapse to one line):

| Tool | Label (`muted`) | Detail (`toolTitle`) | Range (no colour) |
|---|---|---|---|
| `read` | `Read` | basename of `path` (`file_path`) | ` L{start}-{end}` from `offset`/`limit` (start = offset > 0 ? offset : 1; end = start + limit - 1; ` L{start}-` without limit; nothing when neither is given) |
| `grep` | `Searched text` | `pattern` | – |
| `find` (notagent `find_filesystem`) | `Searched files` | `pattern` | – |
| (notagent `find_codebase`) | `Searched code` | `query` | – |
| `ls` | `Listed` | `path`, or `.` when empty | – |

Kinds for the summary: `read` = read, `ls` = listing, everything else = search.

Summary (`explore_block.rs:425-450`): parts joined by `, `: `N search` / `N searches`,
`N read` / `N reads`, `N listing` / `N listings`, `N failed`.

Rendering, collapsed (default):

```

● Exploring (1s)
  Read lib.rs L1-200
  Searched text fn parse
  1 search, 1 read
```

* Row 0: blank.
* Row 1: `heading(label, state)` + runtime. Label `Exploring` until the block is closed and every
  call completed (or the block is replayed), then `Explored`. State: running (blinking dim dot) if
  any started call is incomplete or the block is still open with started calls; else error (any
  failed call) ; else success (settled); else queued. Runtime: `fg(muted, " (1s)")` — the whole
  ` (…)` in `muted` — live only once ≥ 1 s, final `(850ms)` / `(2s)`; replayed blocks have none.
* If more than 4 entries, collapsed shows `  ...` (plain, no colour), then only the **last 4**.
* Entry rows: `"  "` + `fg(muted,label)` + `" "` + `fg(toolTitle,detail)` + range.
* Summary row: `"  "` + `fg(muted, summary)`.
* If more than 4 entries: hint row `"  "` + `fg(muted, "(N more, ctrl+o to expand)")` (collapsed)
  or `fg(muted, "(ctrl+o to collapse)")` (expanded). The text `ctrl+o` is literal here.
* Every row is cut to `W` without ellipsis.

Collapsed with 5 searches (frame derived from the badge-style test
`the_collapsed_block_shows_the_last_four_rows`, dot ordering from `render_dot`):

```

● Exploring (3s)
  ...
  Searched files pattern-1
  Searched files pattern-2
  Searched files pattern-3
  Searched files pattern-4
  5 searches
  (1 more, ctrl+o to expand)
```

Expanded: the header loses its dot and bold, and every entry gets its own dot:

```

  Explored (3s)
● Searched files pattern-0
● Searched files pattern-1
● Searched files pattern-2
● Searched files pattern-3
● Searched files pattern-4
  5 searches
  (ctrl+o to collapse)
```

(header `"  " + fg(muted,"Explored")` + muted runtime; entry dot per entry state: success /
error / running-blinking / queued.)

Failed read (pinned by e2e `tool_display.rs`: `Read does-not-exist.txt`, `1 read, 1 failed`):

```

● Explored (12ms)
  Read does-not-exist.txt
  1 read, 1 failed
```
(dot `error`.)

A result that arrives after its block was settled and written to scrollback gets a new one-entry
settled block of its own.

A `read` of a loaded skill's file (the path resolved like the read tool: a leading `@` dropped, `~`
expanded, relative to the session cwd) is not an explore entry. It closes the open block and gets a
tool block of its own: `● Skill (<name>)` with the name in `accent`, then `fg(muted, "loaded N tokens")`
(estimated from the loaded text, formatted like the footer counts) once the result arrived, or the error.
Expanded, the loaded text replaces the token line. A `read` is drawn only once its arguments are
complete, so a streaming path never starts as an explore entry and moves.

```

● Skill (lazy-coder)
  loaded 1.6k tokens
```

### 4.10 Bash mode (`!command`, `!!command`)

`na/modes/interactive/components/bash_execution.rs:196-395`. Started from the editor with a
leading `!` (`!!` = excluded from context). Appended to the transcript (or to the pending region
while the agent is streaming, moved into the transcript afterwards). No user message row is shown.

Dot rendering:

* `Spacer(1)`.
* Title row: `heading("Bash", state)` or `heading("Bash (excluded from context)", state)`; state
  running / success (exit 0) / error (non-zero exit or cancelled). While running:
  `+ fg(muted, " (escape/ctrl+c to cancel)")`.
* Command row: Text(paddingX 2): `fg(c, "$ " + command)` where `c = bashMode` (`!`) or `dim` (`!!`);
  not bold.
* Output (all lines `fg(muted)`), as Text/preview with paddingX 2 (wraps at `W - 4`) whose source
  starts with `\n`, i.e. **one blank row** before the output:
  * collapsed: the last 20 **logical** lines are taken, then the last 20 **visual** rows of
    `"\n" + lines` are shown (so the blank separator row disappears once the output fills 20 rows);
  * expanded: all lines (after context truncation to 2000 lines / 50 KB).
* After completion, a status Text (paddingX 2) whose source starts with `\n` (one blank row), lines:
  * hidden lines collapsed: `fg(muted,"... N more lines (")` + `fg(dim,"ctrl+o")` +
    `fg(muted," to expand")` + `fg(muted,")")`; expanded with hidden lines:
    `fg(muted,"(")` + `fg(dim,"ctrl+o")` + `fg(muted," to collapse")` + `fg(muted,")")`;
  * cancelled: `fg(warning,"(cancelled)")`; non-zero exit: `fg(error,"(exit N)")`;
  * truncated with a full-output file: `fg(warning, "Output truncated. Full output: <path>")`.

Frames, running:

```

● Bash (escape/ctrl+c to cancel)
  $ ls -la

  total 8
  drwxr-xr-x  3 dev staff  96 Nov 25 10:00 .
```

Finished with exit 1:

```

● Bash
  $ false

  (exit 1)
```

(dot `error`; `$ false` in `bashMode`; `(exit 1)` in `error`.)

Output column is 2 (pinned by `shell_and_exploration_share_the_dot_margin_and_body_column`).

### 4.11 Compaction summary, branch summary, skill invocation, custom messages

All dot variants: no background, no padding rows; header uses the dim-dot "badge" (2.2).

**Compaction summary** (`compaction_summary_message.rs:51-133`), preceded by a chat Spacer(1).
Token string: `B → A` with thousands separators (`12,345 → 3,456`), or just `B`.

Collapsed (one row):

```

● Compaction Compacted from 12,345 → 3,456 tokens (ctrl+o to expand)
```
(`●` dim; `Compaction` bold default fg; `Compacted from … tokens (` and ` to expand)` in
`customMessageText`; `ctrl+o` in `dim`.)

Expanded:

```

● Compaction
  Compacted from 12,345 → 3,456 tokens

  <summary markdown>
```
(Markdown paddingX 2, default colour `customMessageText`; the first line is
`**Compacted from … tokens**`, i.e. bold.)

**Branch summary** (`branch_summary_message.rs:50-117`): collapsed
`● Branch Branch summary (ctrl+o to expand)`; expanded `● Branch`, then Markdown pad 2 of
`**Branch Summary**\n\n<summary>`.

**Skill invocation** (`skill_invocation_message.rs:49-103`): collapsed
`● Skill ` + `fg(customMessageText, name)` + `fg(dim, " (ctrl+o to expand)")`; expanded
`● Skill`, then Markdown pad 2 of `**<name>**\n\n<content>`.

**Custom / extension message** (`custom_message.rs:59-128`), shown only when `display` is true:
Spacer(1), `● <DisplayName(customType)>`, then the content as Markdown paddingX 2, default colour
`customMessageText`. No collapse.

```

● Note
  Remember to run the formatter.
```

Pinned by `expanded_message_boxes_keep_content_under_the_dot_title` (`tests/dot_display.rs`):
first row starts `● `, body text starts in column 2.

### 4.12 Errors, warnings, status notices, retry

| Element | Exact text | Style | Source |
|---|---|---|---|
| assistant stop `length` | `Response was truncated before completion.` | Spacer(1) + Text(padX = outputPad) `fg(error)` | `assistant_message.rs:687-697` |
| assistant aborted (no tool calls) | the error message unless empty or `Request was aborted`, else `Operation aborted`; with retries: `Aborted after N retry attempt` / `attempts` | same | `assistant_message.rs:698-714`, `events.rs:172-184` |
| assistant error (no tool calls) | `Error: <message>` (`Unknown error` if empty) | same | `assistant_message.rs:715-727` |
| error notice | `Error: <message>` | Spacer(1) + Text(padX = outputPad) `fg(error)` | `interactive_mode.rs:8523-8533` |
| warning notice | `Warning: <message>` | Spacer(1) + Text(padX 1) `fg(warning)` | `interactive_mode.rs:8535-8545` |
| status notice | e.g. `Tool output: expanded`, `Thinking blocks: hidden`, `Session compacted 2 times`, `Auto-compaction cancelled` | Spacer(1) + Text(padX 1) `fg(dim)`; a new status replaces the previous one in place when the previous status is still the last transcript entry | `interactive_mode.rs:8477-8521` |
| retry failed | `Error: Retry failed after N attempts: <error>` | error notice | `events.rs:447-464` |
| auto-compaction error | `<message>` | Spacer(1) + Text(padX 1) `fg(error)` | `events.rs:410-421` |
| manual compaction cancelled | `Error: Compaction cancelled` | error notice | `events.rs:393-398` |

Frame (`W = 60`):

```

 Error: 429 rate limit exceeded
```

The retry countdown itself is a **status indicator** (section 5): `Retrying (1/3) in 3s... (escape to
cancel)`, colour `warning`, counted down every second.

### 4.13 Context-fold

notagent's context folding has no dedicated transcript element: the fold reminder is a hidden
custom message (`display: false`). The `context_fold` tool shows as an ordinary tool block
(`na/core/tools/context_fold.rs:169-199`): header `● Context_fold (fold <from> .. <to>)`,
`(unfold <id>)`, `(search <query>)`; result text (uncoloured) at column 2.

**notagent-lite difference.** With both bounds omitted, the header is `● Context_fold (fold default range)`.
With one bound, the call text is `(fold from <from>)` or `(fold through <to>)`.
File recovery shows `● Context_fold (restore_to_file <id>)`, with the saved path in the ordinary result.
Reading one folded result shows `● Context_fold (read <entry_id>)`. A fold the runtime made on its own shows
as a status notice: `Folded <n> finished step(s) automatically, about <tokens> tokens`.

### 4.14 Compaction in progress

Shown **inside the transcript** (not in the status region): Spacer(1) + a compaction status
indicator (5.1) with prefix `* `; replaced by the compaction summary when it ends
(`interactive_mode.rs:8573-8612`).

### 4.15 Images

Tool result images: Spacer(1), then the image (kitty / iTerm2 protocols) inset 2 columns, max
width 60 cells (setting). Without image support: a text fallback line in `toolOutput`.

### 4.16 Loaded-resources listing (startup, optional)

`interactive_mode.rs:3187-3382`: per section a `fg(mdHeading,"[Context]")` (also `[Skills]`,
`[Prompts]`, `[Themes]`) followed by a collapsed line `fg(dim, "  a, b, c")`, Spacer(1) after each
section. Expandable with ctrl+o. Not essential for the chat look.

### 4.17 Complete example (dark theme, `W = 60`)

```

 ╭────────────────────────────────────╮
 │ Welcome to notagent v0.1.81        │
 │ Send /help for help information.   │
 │                                    │
 │ Directory: ~/projects/demo         │
 │ Git: main                          │
 │ Model: anthropic/claude-sonnet-4-5 │
 ╰────────────────────────────────────╯

❯ fix the failing test                                         <- userMessageBg, full width

* Thought (4s) (ctrl+o to expand)

⠿ I'll look at the parser test first.

● Explored (1s)
  Read parser.rs L1-200
  Searched text fn parse
  1 search, 1 read

● Edit (src/parser.rs) +1 -1
   10 fn parse() {
  -11     let x = 1;
  +11     let x = 2;
   12 }

● Bash ($ cargo test)
  test result: ok. 3 passed; 0 failed
  (2s)

⠿ Fixed: the off-by-one in `parse`.
                                                               <- status row 1 (blank)
* Worked for 14s                                               <- status row 2, dim
────────────────────────────────────────────────────────────   <- borderMuted
❯ █
────────────────────────────────────────────────────────────
  ↑12k ↓1.4k R45k CHR92.1% $0.042 6.1%/200k  claude-sonnet-4-5 • medium
```

(The footer line in this example is wider than 60 and would be truncated as described in 7.2;
it is shown untruncated for readability.)

---

## 5. Working indicator / status region

`na/modes/interactive/components/status_indicator.rs`, `tui/components/loader.rs`,
`tui/components/shimmer.rs`, `events.rs:12-34`, `344-362`.

### 5.1 Kinds and texts

| Kind | Message | Base colour | Prefix | Clock suffix | Shown in |
|---|---|---|---|---|---|
| Working | `Working...` (or a custom working message) | `text` | `* ` | yes | status region, from `AgentStart` |
| Compaction | `Compacting context... (escape to cancel)` (manual); `Auto-compacting... (escape to cancel)` (threshold); `Context overflow detected, Auto-compacting... (escape to cancel)` (overflow) | `text` | `* ` | yes | transcript (4.14) |
| Branch summary | `Summarizing branch... (escape to cancel)` | `text` | none | yes | status region |
| Retry | `Retrying (A/M) in Ss... (escape to cancel)`, `S = ceil(remainingMs/1000)`, updated each second | `warning` | none | **no** | status region |

### 5.2 Layout

* The indicator renders **2 rows**: a blank row, then the message row. `IdleStatus` renders 2 rows
  of spaces, so the status region is always 2 rows high.
* Working / Compaction: the message row is `* ` + message + suffix, starting in **column 0**
  (`*` in column 0, message in column 2), wrapped continuation rows start with 2 spaces; width
  `< 4` renders two blank rows (pinned by
  `working_and_worked_align_with_message_text_and_fit_narrow_terminals`). Implementation: the
  loader text is a Text with paddingX 1 rendered at `W - 1`; the first content row's leading space
  is replaced by the 2-column prefix, other rows get one extra leading space.
* Retry / Branch summary: Text with paddingX 1 → message starts in column 1.
* **No spinner glyph.** The message animates itself (shimmer, 5.5). If the theme is not truecolour
  (no RGB for the base colour) the message is drawn statically in its base colour.
* Clock suffix (not shimmered): appears once ≥ 1 s: `" "` + `fg(dim,"(")` + `fg(muted,"1s")` +
  `fg(dim,")")`; format 5.3; checked every 250 ms, redrawn only when the text changes.

Frames:

```

* Working...
```

```

* Working... (12s)
```

After the run (`AgentEnd`), the indicator **settles** and stays until the next run starts: the
whole row including the prefix becomes `fg(dim, "* Worked for D")`, `D` = `850ms` below 1 s else
`14s` / `2m 3s`; no animation.

```

* Worked for 14s
```

Retry:

```

 Retrying (2/5) in 3s... (escape to cancel)
```

### 5.3 Duration format

`theme.rs:522-554` (pinned by `every_running_time_is_written_the_same_way`):

* `format(d)`: `h > 0` → `"{h}h {m}m"`; `m > 0` → `"{m}m {s}s"`; else `"{s}s"` (floor; `0s`, `59s`,
  `1m 0s`, `1m 35s`, `1h 0m`, `1h 5m`).
* live: nothing below 1 s, else `format(d)`.
* precise (final): below 1 s `"{ms}ms"`, else `format(d)`.

### 5.4 Running-dot blink

`tui/activity.rs` (pinned by `all_markers_share_phase_and_leave_unchanged_lines_shared`,
`completing_during_the_hidden_phase_restores_a_static_colored_dot`):

* Period 1200 ms from one global epoch: `●` visible for `[0, 600)` ms, replaced by a single space
  for `[600, 1200)` ms. All running dots on screen share the phase.
* Only the dot changes; the rest of the row is untouched; the row width stays the same.
* Animation runs only when: dot style, no selector/dialog overlay open, the terminal has focus
  (focus reporting `ESC[?1004h`), and the row is visible. Rows in native scrollback keep their last
  painted phase. A finished dot is always drawn (success/error colour), never blank.
* Queued and replayed rows never blink.

### 5.5 Shimmer

`tui/components/shimmer.rs` (pinned by its tests):

* `base` = RGB of the indicator's base colour (`text`: dark (212,212,212), light (31,35,40); retry:
  `warning`). `fade` = the terminal background reported via OSC 11, or, if unknown, black when the
  Rec. 601 luma of `base` > 127.5 else white.
* The animated string is `prefix + message` (e.g. `* Working...`); suffix excluded.
* `period = chars + 20`; `position = ((elapsed mod 2.0 s) / 2.0 s) · period`.
* For character `i`: `d = |i + 10 − position|`; if `d > 5` → `f = 0`, else
  `f = 0.5 · (1 + cos(π · d / 5)) · 0.9`.
* colour = `round(base · (1 − f) + fade · f)` per channel, emitted as `ESC[38;2;r;g;bm` once per run
  of equal colour; string ends with `ESC[39m`.
* Frame interval 32 ms; position derived from wall time.

---

## 6. Editor

`na/modes/interactive/components/custom_editor.rs:105-115`, `tui/components/editor.rs:414-425`,
`2276-2392`, theme `theme.rs:2727-2732`.

* `paddingX = editorPaddingX (default 0) + 2` → **2**.
* Rows: top border, visible content rows, bottom border, then the autocomplete list (if open).
* Border row: `"─" × W`, each glyph `fg(borderMuted)` (dark #505050, light #b0b0b0). When the text
  (after leading whitespace) starts with `!`, the border colour is `bashMode`
  (`interactive_mode.rs:2651-2653`, `8552-8560`). The thinking level does **not** change the
  border colour.
* Content rows: 2 spaces + text + padding + 2 spaces. Layout width `W - 4` (the cursor may spill
  into the right padding). On the **first visible content row** the first padding column is
  replaced by `fg(muted, "❯")` → `❯ text`. Other rows start with 2 spaces.
* Cursor: inverse video on the character under the cursor; at end of line an inverse space
  (`ESC[7m ESC[0m`). A hardware-cursor marker is emitted at the cursor position while focused.
* No placeholder text.
* Max visible content rows: `max(5, floor(terminalRows · 3 / 10))`; scrolls to keep the cursor
  visible. When rows are hidden above, the top border becomes `─── ↑ N more ` followed by `─` to
  `W`; below: `─── ↓ N more ` + `─`… (whole string in the border colour; if `W` is too small, cut
  and ended with `...`).
* New line: `shift+enter` / `ctrl+j`. Large pastes collapse to `[paste #N +M lines]` markers.
* Autocomplete list rows: inside the same 2-column left/right padding; colours: selected prefix and
  text `accent`, descriptions / scroll info / no-match `muted`.

[observed] empty editor at `W = 80`:

```
────────────────────────────────────────────────────────────────────────────────
❯ █
────────────────────────────────────────────────────────────────────────────────
```

With a draft (pinned by `input_text_keeps_its_marker_and_spacing_when_padding_changes`):

```
────────────────────────────────────────
❯ alpha beta gamma delta
  second line
────────────────────────────────────────
```

---

## 7. Footer

`na/modes/interactive/components/footer.rs:343-629`.

### 7.1 Rows

1. **Stats row** (always).
2. **Location row** (shown when either side has text). The left side shows `cwd` (home → `~`) and
   ` (branch)` when `showWorkspaceInFooter` is on (default **off**). The right side, under the model,
   shows the session name in `success`, with the first-prompt fallback visible while automatic naming
   runs, and the goal indicator of the `goal` extension in `accent`
   (section [Session goals](#session-goals)). When both exist they are joined as
   `name` + `fg(dim," • ")` + `goal`, so the goal ends the row. The right side shares the stats row's
   right edge and gap and keeps its room: a location that does not fit beside it is truncated with
   `fg(dim,"...")`. The goal keeps its room before the name: a name that does not fit beside the goal
   is truncated with `fg(dim,"...")` and left out when there is no room for more than the ellipsis. A
   right side wider than the row is cut without an ellipsis.
   The notagent-lite owner chose this layout. The source product joins location and name on the left
   with ` • ` and draws a third row `fg(dim,"[goal ")` + `fg(c, "● <status> · <turns> · <tokens>")` +
   `fg(dim,"]")`.

Each row starts with 2 spaces; content width `W - 4` (padding `min(2, floor(W/2))` on each side);
rows are **not** padded on the right, so the stats row ends at column `W - 3` (two columns free on
the right; pinned by `all_footer_rows_align_with_message_text_and_preserve_the_right_inset`).

### 7.2 Stats row

Left part, space-separated, each only when non-zero / applicable:

| Part | Format |
|---|---|
| mode label (notagent modes; notagent-lite: omit) | `bold(fg(modeColour, id))`, `plan (read-only)` style for read-only modes; `manual` uses `dim` |
| input tokens | `↑` + tokens |
| output tokens | `↓` + tokens |
| cache read | `R` + tokens |
| cache write | `W` + tokens |
| cache hit rate (if R or W > 0 and the latest assistant usage has prompt tokens) | `CHR{rate:.1}%`, rate = cacheRead / (input + cacheRead + cacheWrite) of the **latest** assistant message |
| MCP | `mcp N` or `fg(warning, "mcp N+K!")` |
| cost (not for subscription providers) | `${cost:.3}` |
| context | `{pct:.1}%/{window}` or `?/{window}` after compaction; `fg(warning)` when pct > 70, `fg(error)` when pct > 90 |

Token format (`footer.rs:27-41`): `< 1000` → `999`; `< 10 000` → `1.2k`; `< 1 000 000` → `12k`
(rounded half up); `< 10 000 000` → `1.2M`; else `12M`. Usage totals sum all assistant messages,
tool results with usage, branch summaries and compactions of the session.

Right part: `model.id`; if the model supports reasoning: ` • <level>` (`off` shows
`thinking off`; levels `minimal`, `low`, `medium`, `high`, `xhigh`, `max`); if background shells
run: ` • ` + `fg(accent, "N bash")`. If more than one provider is available and it fits:
`(<provider>) ` prefixed. No model: `no-model`.

Assembly:

* Left truncated with `...` to the content width if needed.
* If `left + 2 + right ≤ contentWidth`: `left + spaces + right`, right-aligned to the content
  width. Else the right part is truncated (no ellipsis) to `contentWidth − left − 2`, or dropped.
* Colouring: `fg(dim, left)` and separately `fg(dim, padding + right)`.
* **Source product quirk:** because `fg` closes with `ESC[39m` and does not re-open, any text
  in the left part that follows an inner coloured segment (mode label, warning-coloured MCP or
  context) is drawn in the **default foreground**, not dim. [observed] `  manual 0.0%/0 … unknown`
  renders `manual` dim+bold and ` 0.0%/0` in the default foreground.

Example, `W = 80`, no mode:

```
  ↑12k ↓1.4k R45k W3.1k CHR92.1% $0.042 6.1%/200k   claude-sonnet-4-5 • medium
```

With notagent's default mode label:

```
  manual ↑12k ↓1.4k R45k CHR92.1% $0.042 6.1%/200k  claude-sonnet-4-5 • medium
```

### 7.3 notagent-lite difference

notagent-lite applies a foreground to each segment independently. Separators and padding use
their own foreground after every segment, including after a warning or error. Width, alignment
and truncation still use visible columns. A clipped segment retains its foreground.

| Segment | Theme colour |
|---|---|
| Model ID | `text` in bold |
| Provider prefix and `no-model` hint | `dim` |
| Thinking level | Editor border token for that level (`thinkingOff`, `thinkingMinimal`, `thinkingLow`, `thinkingMedium`, `thinkingHigh`, `thinkingXhigh`, `thinkingMax`). The `thinking off` label is bold for legibility. |
| Working directory | `border` (blue in both built-in themes) |
| Git branch | `muted` |
| Session name | `success` |
| Token counters and cost | `muted` |
| Cache hit rate | `success` at 90% and above, `warning` from 70% to below 90%, `error` below 70% |
| Context fill | `error` above 90%, `warning` above 70% through 90%, `muted` through 70% or while shown as `?` |
| Running-shell count | `borderAccent` (cyan in dark, teal in light) |
| Separators, branch parentheses, padding and truncation dots | `dim` |

---

## 8. Pending messages region

`interactive_mode.rs:6711-6746`. When messages are queued while the agent runs:

```

 Steering: also update the changelog
 Follow-up: then run the linter
 ↳ Alt+Up to edit all queued messages
```

Spacer(1), then one TruncatedText(padX 1) per message, all `fg(dim)`; `Steering: ` /
`Follow-up: ` prefixes; last row `↳ <key> to edit all queued messages` (key capitalised,
`Option+Up` on macOS). Bash-mode blocks started during streaming also sit here until the run ends.

---

## 9. Markdown

`tui/components/markdown.rs:202-1100`, theme `theme.rs:2679-2711`. Close to pi-tui's Markdown;
differences are called out with **pi differs**.

### 9.1 Blocks

| Token | Rendering |
|---|---|
| heading level 1 | `fg(mdHeading, bold(underline(text)))`; **no `#` prefix**; blank row after unless the next token is a space token |
| heading level ≥ 2 | `fg(mdHeading, bold(text))`; **no `#` prefix at any level** (**pi differs**: pi prefixes `### ` for level ≥ 3) |
| paragraph | inline text; blank row after unless next token is a list or a space token |
| code block | `fg(mdCodeBlockBorder, "```" + lang)`, then each code line as `"  "` + highlighted line (9.3), then `fg(mdCodeBlockBorder, "```")`; blank row after unless next is space. The fences are shown literally. A streamed partial closing fence is trimmed (no flicker) |
| list | unordered marker normalised to `- ` (assistant) or the source marker `- `/`* `/`+ ` (user, preserve option); ordered `N. ` (assistant: renumbered from the start number; user: source `N.`/`N)`); marker `fg(mdListBullet)`; task items add `[x] ` / `[ ] ` (also bullet colour); nested lists indent 4 spaces per depth; continuation rows indent by the marker width; loose lists add a blank row between items |
| blockquote | each wrapped row `fg(mdQuoteBorder, "│ ")` + `fg(mdQuote, italic(text))`, content width `W − 2` |
| hr | `fg(mdHr, "─" × min(W, 80))` |
| table | box table with `┌─ … ─┬─ … ─┐`, header row cells **bold**, `├─┼─┤` separators between header and every body row, `└─┴─┘`; cells padded; `│ a │ b │`. Column widths: natural widths if they fit, else min word widths (max 30) plus proportional growth. If the table is too cramped (rule in `markdown.rs:608-649`), or `W < 4·cols + 1`, it renders as **records**: per row, `bold(label)` + 2 spaces + value (labels aligned) or label line + value indented 2, rows separated by `─` × W (**pi differs**: no record fallback) |
| html | raw text |
| LaTeX `$…$` / `$$…$$` | rendered to Unicode when supported, else raw (UNVERIFIED for exact output; out of scope) |

### 9.2 Inline

* bold → `bold`, italic → `italic`, strikethrough → `strikethrough`.
* inline code → `fg(mdCode, text)`, **no backticks**.
* link → `fg(mdLink, underline(text))`; if the terminal supports OSC 8 the styled text is wrapped
  in a hyperlink and nothing else is shown; otherwise, when the text differs from the href (ignoring
  `mailto:`), ` (href)` follows in `fg(mdLinkUrl)`.
* After every inline styled span the surrounding default style is re-applied.
* Wrapping: every rendered line is word-wrapped at the content width with ANSI carried over.

### 9.3 Syntax highlighting

Code blocks use a highlight.js-compatible highlighter only when the fence names a supported
language; no language (or unsupported) → every line `fg(mdCodeBlock)` (no auto-detection). Scope →
theme key (`theme.rs:2500-2537`):

| Scope | Key | Scope | Key |
|---|---|---|---|
| keyword | syntaxKeyword | function, title | syntaxFunction |
| built_in, class, type | syntaxType | literal, number | syntaxNumber |
| string, regexp | syntaxString | comment, doctag | syntaxComment |
| meta | muted | tag, punctuation | syntaxPunctuation |
| name | syntaxKeyword | attr, variable, params | syntaxVariable |
| operator | syntaxOperator | emphasis / strong / link | italic / bold / underline |
| addition | toolDiffAdded | deletion | toolDiffRemoved |

File-extension → language map for diffs and `write`: `theme.rs:2605-2676` (ts/tsx → typescript,
js/jsx/mjs/cjs → javascript, py, rb, rs, go, java, kt, swift, c/h, cpp/cc/cxx/hpp, cs, php,
sh/bash/zsh → bash, fish, ps1, sql, html/htm, css, scss, sass, less, json, yaml/yml, toml, xml,
md/markdown, dockerfile, makefile, cmake, lua, perl, r, scala, clj, ex/exs, erl, hs, ml, vim,
graphql, proto, tf/hcl). The bash command in the `bash` header uses the same highlighter with
language `bash` (notagent uses a tree-sitter grammar for it; exact token colours UNVERIFIED).

---

## 10. Diff rendering

### 10.1 Diff text format (input)

`na/core/tools/edit_diff.rs:496-616`. One line per row:

* added `+` + new line number right-aligned to `w` + ` ` + content;
* removed `-` + old line number right-aligned + ` ` + content;
* context ` ` + old line number right-aligned + ` ` + content;
* elision ` ` + `w` spaces + ` ...`.
* `w` = digit count of the larger of the old/new line counts. Context radius for edit: 4 lines;
  context between two changes is kept whole when ≤ 8 lines, otherwise 4 + `...` + 4.

### 10.2 Rendering (dot style)

`na/modes/interactive/components/diff.rs:283-539`.

* Lines are parsed as `prefix, lineNum (including its alignment spaces), content`; the visible text
  of every row equals the input line (tabs → 3 spaces).
* **Context row**: `ESC[0m` + `fg(toolDiffContext, " " + lineNum)` + `" "` + highlighted content +
  `ESC[0m`. No background.
* **Removed row**: `W_r` + `fg(toolDiffRemoved, "-" + lineNum)` + `" "` + highlighted content +
  `W_r` + `ESC[39m`, where `W_r` = `ESC[48;2;…m` of `toolDiffRemovedBg`. Padding that follows keeps
  the wash.
* **Added row**: same with `toolDiffAdded` / `toolDiffAddedBg`.
* A run of removed lines is followed by its added lines; when exactly **one** removed and **one**
  added line pair up, the changed words are emphasised: word diff, leading whitespace of the first
  changed part excluded; each changed span gets an emphasis background = the line wash blended 12 %
  toward the diff foreground (`blend = floor(base + (accent − base) · 0.12)` per channel), and the
  line wash is restored after the span. Without truecolour the emphasis is inverse video.
* Unparseable lines: `fg(toolDiffContext, line)` wrapped in `ESC[0m`.
* Syntax colours come from the file path's language; the highlighter's trailing reset is removed so
  the wash survives.

Resolved wash colours (pinned for dark by `the_dark_diff_palette_matches_the_requested_theme_colors`):

| | dark | light |
|---|---|---|
| added line wash | (34,58,43) `#223a2b` | (218,251,225) `#dafbe1` |
| added token emphasis | (31,73,52) | (195,236,204) |
| removed line wash | (74,34,29) `#4a221d` | (255,235,233) `#ffebe9` |
| removed token emphasis | (89,35,31) | (250,213,213) |
| added sign/number fg | (15,188,122) `#0fbc7a` | (34,134,58) `#22863a` |
| removed sign/number fg | (205,49,49) `#cd3131` | (215,58,73) `#d73a49` |

### 10.3 Washed added row (write preview)

`diff.rs:332-339`: `W_a` + `fg(toolDiffAdded, "+" + lineNum)` + `" "` + highlighted content + `W_a`
+ `ESC[39m`.

### 10.4 Info line

`diff.rs:341-373`: `fg(muted, …)`: `Added N lines`, `Removed N lines`,
`Added N lines, removed M lines` (`1 line` singular). Used by `write` (and notagent's minified
patch tool); the edit/patch tool does not print it.

---

## 11. Expand / collapse

* One global toggle, `ctrl+o` (`app.tools.expand`), flips `toolOutputExpanded` and applies it to
  every expandable already in the transcript and to every new one (`interactive_mode.rs:3558-3570`):
  tool blocks, thinking runs, explore blocks, compaction/branch/skill blocks, bash-mode blocks,
  startup listing. It then shows the status notice `Tool output: expanded` /
  `Tool output: collapsed` and repaints the transcript (regular mode replays scrollback).
* `shift+ctrl+t` (`app.thinking.toggle`) toggles `hideThinkingBlock`: hidden thinking disappears
  entirely in dot style; status `Thinking blocks: hidden` / `visible`.
* Effects per element:

| Element | Collapsed | Expanded |
|---|---|---|
| thinking run | heading only | heading + italic text |
| bash tool | last 5 visual lines + `... (N earlier lines, ctrl+o to expand)` | all lines + `(ctrl+o to collapse)` |
| write | first 10 lines + `... (N more lines, T total, ctrl+o to expand)` | all lines + `(ctrl+o to collapse)`* |
| edit | full diff | full diff + `(ctrl+o to collapse)`* |
| explore | last 4 entries + `...` + hint | header without dot, all entries with own dots |
| bash mode | last 20 lines + `... N more lines (ctrl+o to expand)` | all lines + `(ctrl+o to collapse)` (only if lines were hidden) |
| compaction / branch / skill | one row | header + markdown body |
| generic tool | first result line(s) | + pretty argument JSON + `(ctrl+o to collapse)` |

\* The `(ctrl+o to collapse)` row of a tool block appears whenever the block is expanded and its
result has non-blank text output (`tool_execution.rs:761-777`); for `write`/`edit` successes the
result text is usually `Successfully …`, so the row appears. UNVERIFIED for the exact result text of
notagent-lite's tools.

---

## 12. Streaming, wrapping and redraw behaviour

* **Streaming text (regular mode)** (`assistant_message.rs:148-911`): the active message is mutable
  at the bottom of the transcript. Completed plain paragraphs (ended by `\n\n`, not starting with
  `#`, `-`, `*`, `+`, `>`, `|`, `<`, `` ` ``, `~`, `=`, digits+`.`/`)`, `$$`, `\[`, and containing no
  `|`, `` ` ``, `<`, `>`, `[`, `]`, `!`) are committed to native scrollback once; anything structural
  (code fences, lists, tables, math) is held in the mutable tail until the message ends. The
  committed rows are a prefix of the final rendering, so the end of the stream only appends. While
  thinking is running (live timer), nothing is committed.
* The working indicator stays in the status region during the whole run; there is no
  per-message spinner.
* Tool rows update in place (args streaming for edit/generic tools; partial results; timers).
* **Wrapping**: all text wraps at word boundaries to the available width of its component (user
  message `W−3`, assistant `W−3`, tool body `W−4`, thinking `W−4`, bash-mode `W−4`, notices
  `W−2`). Over-long words are broken. Headers and one-line rows (thinking heading, explore rows,
  footer, pending messages) are truncated instead of wrapped.
* Resizing re-renders everything at the new width (regular mode replays the scrollback, bounded).

---

## 13. Theme

### 13.1 File format

JSON (`na/modes/interactive/theme/dark.json`, `light.json`, schema `theme-schema.json`):

```json
{
  "$schema": "…/theme-schema.json",
  "name": "dark",
  "vars": { "gray": "#808080", "text": "#d4d4d4" },
  "colors": { "muted": "gray", "text": "text", "customMessageLabel": "#9575cd" },
  "export": { "pageBg": "#18181e", "cardBg": "#1e1e24", "infoBg": "#3c3728" }
}
```

* A colour value is `"#rrggbb"`, a variable name from `vars` (resolved recursively; cycles and
  missing names are errors), `""` (terminal default: `ESC[39m` / `ESC[49m`), or an integer 0-255
  (xterm-256 index).
* All keys of 13.2 are required except the optional ones: `badgeText`, `scrollbarThumb`,
  `searchMatchBg`, `searchMatchText`, `toolDiffAddedBg`, `toolDiffRemovedBg`,
  `toolPendingBadgeBg`, `toolSuccessBadgeBg`, `toolErrorBadgeBg`, `customMessageBadgeBg`,
  `thinkingMax`, `modePlan`, `modeAcceptEdits`, `modeAuto`, `modeYolo` (`theme.rs:1102-1172`).
* Fallbacks for missing optional keys (`theme.rs:784-815`, `896-969`): `thinkingMax`→`thinkingXhigh`,
  `scrollbarThumb`/`searchMatchBg`→`selectedBg`, `searchMatchText`→`text`, `badgeText`→`text`,
  `modePlan`→`success`, `modeAcceptEdits`→`accent`, `modeAuto`→`warning`, `modeYolo`→`error`,
  `toolDiffAddedBg`→`toolSuccessBg`, `toolDiffRemovedBg`→`toolErrorBg`, each `*BadgeBg`→its block bg.
* Background keys (emit `48;…`): `selectedBg`, `scrollbarThumb`, `searchMatchBg`, `userMessageBg`,
  `customMessageBg`, `toolPendingBg`, `toolSuccessBg`, `toolErrorBg`, `toolDiffAddedBg`,
  `toolDiffRemovedBg`, the four `*BadgeBg`. All others are foreground keys.
* Colour depth: truecolour → `ESC[38;2;r;g;bm`; otherwise the hex is mapped to the nearest xterm-256
  colour (6×6×6 cube or 24-step grey ramp, whichever is closer) → `ESC[38;5;nm`.
* Default theme when none is set: `dark`, unless `COLORFGBG` says the background is light
  (`theme.rs:1885-1965`); the setting may be `light/dark` pairs resolved by terminal detection.

### 13.2 Keys with default values

Format: `colors` entry → resolved value (decimal RGB).

| Key | dark | light |
|---|---|---|
| `accent` | `accent` → #B2B9F9 (178,185,249) | `accent` → #22D3EE (34,211,238) |
| `border` | `blue` → #5f87ff (95,135,255) | `blue` → #547da7 (84,125,167) |
| `borderAccent` | `cyan` → #00d7ff (0,215,255) | `teal` → #5a8080 (90,128,128) |
| `borderMuted` | `darkGray` → #505050 (80,80,80) | `lightGray` → #b0b0b0 (176,176,176) |
| `success` | `toolSuccessBadgeBg` → #46a75b (70,167,91) | `toolSuccessBadgeBg` → #286e33 (40,110,51) |
| `error` | `toolErrorBadgeBg` → #e66073 (230,96,115) | `toolErrorBadgeBg` → #9a2739 (154,39,57) |
| `warning` | `yellow` → #f6e2b7 (246,226,183) | `yellow` → #9a7326 (154,115,38) |
| `muted` | `gray` → #808080 (128,128,128) | `mediumGray` → #6c6c6c (108,108,108) |
| `dim` | `dimGray` → #666666 (102,102,102) | `dimGray` → #767676 (118,118,118) |
| `text` | `text` → #d4d4d4 (212,212,212) | `text` → #1f2328 (31,35,40) |
| `thinkingText` | `gray` → #808080 (128,128,128) | `mediumGray` → #6c6c6c (108,108,108) |
| `badgeText` | (absent → `text`) #d4d4d4 (212,212,212) | `badgeText` → #f0f0f1 (240,240,241) |
| `selectedBg` | `selectedBg` → #3a3a4a (58,58,74) | `selectedBg` → #d0d0e0 (208,208,224) |
| `scrollbarThumb` | `selectedBg` → #3a3a4a (58,58,74) | `selectedBg` → #d0d0e0 (208,208,224) |
| `searchMatchBg` | `selectedBg` → #3a3a4a (58,58,74) | `selectedBg` → #d0d0e0 (208,208,224) |
| `searchMatchText` | `text` → #d4d4d4 (212,212,212) | `text` → #1f2328 (31,35,40) |
| `userMessageBg` | `userMsgBg` → #343541 (52,53,65) | `userMsgBg` → #e8e8e8 (232,232,232) |
| `userMessageText` | `text` → #d4d4d4 (212,212,212) | `text` → #1f2328 (31,35,40) |
| `customMessageBg` | `customMsgBg` → #2d2838 (45,40,56) | `customMsgBg` → #ede7f6 (237,231,246) |
| `customMessageText` | `text` → #d4d4d4 (212,212,212) | `text` → #1f2328 (31,35,40) |
| `customMessageLabel` | #9575cd (149,117,205) | #7e57c2 (126,87,194) |
| `toolPendingBg` | `toolPendingBg` → #282832 (40,40,50) | `toolPendingBg` → #e8e8f0 (232,232,240) |
| `toolSuccessBg` | `toolSuccessBg` → #283228 (40,50,40) | `toolSuccessBg` → #e8f0e8 (232,240,232) |
| `toolErrorBg` | `toolErrorBg` → #3c2828 (60,40,40) | `toolErrorBg` → #f0e8e8 (240,232,232) |
| `toolPendingBadgeBg` | #1c2027 (28,32,39) | #1c2027 (28,32,39) |
| `toolSuccessBadgeBg` | #46a75b (70,167,91) | #286e33 (40,110,51) |
| `toolErrorBadgeBg` | #e66073 (230,96,115) | #9a2739 (154,39,57) |
| `customMessageBadgeBg` | `customMsgBadgeBg` → #573590 (87,53,144) | `customMsgBadgeBg` → #573590 (87,53,144) |
| `toolTitle` | `text` → #d4d4d4 (212,212,212) | `text` → #1f2328 (31,35,40) |
| `toolOutput` | `gray` → #808080 (128,128,128) | `mediumGray` → #6c6c6c (108,108,108) |
| `mdHeading` | `text` → #d4d4d4 (212,212,212) | `yellow` → #9a7326 (154,115,38) |
| `mdLink` | #81a2be (129,162,190) | `blue` → #547da7 (84,125,167) |
| `mdLinkUrl` | `dimGray` → #666666 (102,102,102) | `dimGray` → #767676 (118,118,118) |
| `mdCode` | `accent` → #B2B9F9 (178,185,249) | `teal` → #5a8080 (90,128,128) |
| `mdCodeBlock` | `green` → #b5bd68 (181,189,104) | `green` → #588458 (88,132,88) |
| `mdCodeBlockBorder` | `gray` → #808080 (128,128,128) | `mediumGray` → #6c6c6c (108,108,108) |
| `mdQuote` | `gray` → #808080 (128,128,128) | `mediumGray` → #6c6c6c (108,108,108) |
| `mdQuoteBorder` | `gray` → #808080 (128,128,128) | `mediumGray` → #6c6c6c (108,108,108) |
| `mdHr` | `gray` → #808080 (128,128,128) | `mediumGray` → #6c6c6c (108,108,108) |
| `mdListBullet` | `accent` → #B2B9F9 (178,185,249) | `green` → #588458 (88,132,88) |
| `toolDiffAdded` | `diffAdded` → #0fbc7a (15,188,122) | `diffAdded` → #22863a (34,134,58) |
| `toolDiffRemoved` | `diffRemoved` → #cd3131 (205,49,49) | `diffRemoved` → #d73a49 (215,58,73) |
| `toolDiffAddedBg` | #223a2b (34,58,43) | #dafbe1 (218,251,225) |
| `toolDiffRemovedBg` | #4a221d (74,34,29) | #ffebe9 (255,235,233) |
| `toolDiffContext` | `gray` → #808080 (128,128,128) | `mediumGray` → #6c6c6c (108,108,108) |
| `syntaxComment` | #6A9955 (106,153,85) | #008000 (0,128,0) |
| `syntaxKeyword` | #569CD6 (86,156,214) | #0000FF (0,0,255) |
| `syntaxFunction` | #DCDCAA (220,220,170) | #795E26 (121,94,38) |
| `syntaxVariable` | #9CDCFE (156,220,254) | #001080 (0,16,128) |
| `syntaxString` | #CE9178 (206,145,120) | #A31515 (163,21,21) |
| `syntaxNumber` | #B5CEA8 (181,206,168) | #098658 (9,134,88) |
| `syntaxType` | #4EC9B0 (78,201,176) | #267F99 (38,127,153) |
| `syntaxOperator` | #D4D4D4 (212,212,212) | #000000 (0,0,0) |
| `syntaxPunctuation` | #D4D4D4 (212,212,212) | #000000 (0,0,0) |
| `thinkingOff` | `darkGray` → #505050 (80,80,80) | `lightGray` → #b0b0b0 (176,176,176) |
| `thinkingMinimal` | #6e6e6e (110,110,110) | #767676 (118,118,118) |
| `thinkingLow` | #5f87af (95,135,175) | `blue` → #547da7 (84,125,167) |
| `thinkingMedium` | #81a2be (129,162,190) | `teal` → #5a8080 (90,128,128) |
| `thinkingHigh` | #b294bb (178,148,187) | #875f87 (135,95,135) |
| `thinkingXhigh` | #d183e8 (209,131,232) | #8b008b (139,0,139) |
| `thinkingMax` | #ff5fff (255,95,255) | #af005f (175,0,95) |
| `bashMode` | `green` → #b5bd68 (181,189,104) | `green` → #588458 (88,132,88) |
| `modePlan` | #98c379 (152,195,121) | #50a14f (80,161,79) |
| `modeAcceptEdits` | #c678dd (198,120,221) | #a626a4 (166,38,164) |
| `modeAuto` | #ffb90f (255,185,15) | #c18401 (193,132,1) |
| `modeYolo` | #e06c75 (224,108,117) | #e45649 (228,86,73) |

Export-only (HTML export, not chat): dark `pageBg` #18181e, `cardBg` #1e1e24, `infoBg` #3c3728;
light #f8f8f8, #ffffff, #fffae6.

### 13.3 Keys actually used by the dot-style chat

`text`, `muted`, `dim`, `accent`, `success`, `error`, `warning`, `borderMuted`, `bashMode`,
`thinkingText`, `userMessageBg`, `userMessageText`, `customMessageText`, `toolTitle`, `toolOutput`,
`toolDiffAdded`, `toolDiffRemoved`, `toolDiffAddedBg`, `toolDiffRemovedBg`, `toolDiffContext`, all
`md*`, all `syntax*`, `scrollbarThumb` (fullscreen), `mode*` (footer, if modes exist),
`selectedBg`/`accent` (selectors). The `tool*Bg`, `*BadgeBg`, `customMessageBg`,
`customMessageLabel`, `badgeText`, `border`, `borderAccent`, `thinking*` level colours are used
only by the standard/badge styles or by dialogs.

---

## 14. Timing summary

| What | Value | Source |
|---|---|---|
| running-dot blink | 600 ms on / 600 ms off, global phase | `tui/activity.rs:8`, `55-56` |
| shimmer frame | 32 ms | `tui/components/shimmer.rs:20` |
| shimmer sweep | 2.0 s per pass, padding 10, band half-width 5, max fade 0.9 | `shimmer.rs:23-33` |
| status clock check | every 250 ms; text changes once per second | `status_indicator.rs:185-189` |
| retry countdown | 1 s | `status_indicator.rs:291-307` |
| bash header/body timer | 1 s | `bash.rs:1109` |
| thinking heading timer | redraw when the elapsed second changes | `assistant_message.rs:384-400` |
| explore runtime | redraw when the elapsed second changes | `explore_block.rs:198-208` |
| default `Loader` spinner (unused by default) | 80 ms, 10 braille frames | `tui/components/loader.rs:8-9` |

---

## 15. Component map (Rust → element)

| Rust component | Element | Reference |
|---|---|---|
| `InteractiveMode::new` / `mount` | region containers and order | `na/modes/interactive/interactive_mode.rs:1228-1356`, `1556-1632` |
| `InteractiveMode::build_header` | header spacers + card | `interactive_mode.rs:1634-1659` |
| `StartupHeader` | startup card | `na/modes/interactive/components/startup_header.rs:49-111` |
| `UserMessageComponent` | user message | `components/user_message.rs:62-130` |
| `MessageMarker` | `❯` / `⠿` marker column | `components/message_marker.rs:15-41` |
| `AssistantMessageComponent` | assistant text, thinking, stop notices, streaming | `components/assistant_message.rs:447-729`, `761-911` |
| `markdown_transform::format_json_output` | raw JSON → fenced JSON | `components/markdown_transform.rs:66-140` |
| `ToolExecutionComponent` | tool block shell (spacer, header, body inset, hint, images) | `components/tool_execution.rs:592-887`, `955-992` |
| `BadgeCallHeader`, `under_badge` | header row with call text in parentheses | `tool_execution.rs:40-145` |
| `status_marker::dot`, `heading` | `●` + bold label | `components/status_marker.rs:12-24` |
| `theme::badge` (dot branch) | message-block header | `na/modes/interactive/theme/theme.rs:406-413` |
| `components::indent_lines`, `tool_content_width` | outer inset (0 in dot) | `na/modes/interactive/components.rs:53-91` |
| `BashToolDefinition::render_call/render_result` | bash header, output preview, timing | `na/core/tools/bash.rs:1106-1372`, `1426-1493` |
| `format_bash_badge_running_suffix` | `[E / T]` suffix | `bash.rs:1181-1215` |
| `format_write_call` / `format_write_result` | write preview and errors | `na/core/tools/write.rs:263-381` |
| `EditCallComponent`, `build_edit_call_component`, `format_edit_result` | edit preview/result | `na/core/tools/edit.rs:212-243`, `352-468`, `519-648` |
| `generate_diff_string` | diff text format | `na/core/tools/edit_diff.rs:496-616` |
| `render_diff`, `washed_diff_line`, `context_line`, `washed_added_row`, `info_line_text`, `diff_wash` | diff rows, washes, info line | `components/diff.rs:21-55`, `283-373`, `389-539` |
| `ExploreBlockComponent::render_dot` | read/grep/find/ls group | `components/explore_block.rs:252-346`, `425-450` |
| `BashExecutionComponent` | `!` / `!!` bash mode | `components/bash_execution.rs:196-395` |
| `CompactionSummaryMessageComponent` | compaction summary | `components/compaction_summary_message.rs:51-133` |
| `BranchSummaryMessageComponent` | branch summary | `components/branch_summary_message.rs:50-117` |
| `SkillInvocationMessageComponent` | skill block | `components/skill_invocation_message.rs:49-103` |
| `CustomMessageComponent` | custom/extension message | `components/custom_message.rs:59-128` |
| `ContextFoldToolDefinition::render_call` | context-fold tool row text | `na/core/tools/context_fold.rs:169-199` |
| `show_status` / `show_error` / `show_warning` | notices | `interactive_mode.rs:8477-8545` |
| `StatusIndicator` (`working`, `retry`, `compaction`, `branch_summary`, `settle`), `IdleStatus` | status region | `components/status_indicator.rs:124-369` |
| `Loader` | message row of the indicator | `crates/notagent-tui/src/components/loader.rs:249-258` |
| `shimmer` | travelling fade | `crates/notagent-tui/src/components/shimmer.rs:51-112` |
| `ActivityClock`, `RUNNING_DOT` | blink | `crates/notagent-tui/src/activity.rs:7-120` |
| `show_compaction_chat_indicator` | compaction-in-progress row | `interactive_mode.rs:8573-8612` |
| `update_pending_messages_display` | queued messages | `interactive_mode.rs:6711-6746` |
| `handle_bash_command` | where bash-mode blocks go | `interactive_mode.rs:6577-6618` |
| `CustomEditor::render` | `❯` prompt in the editor | `components/custom_editor.rs:105-115` |
| `Editor::render`, `create_scroll_border` | editor borders, rows, cursor, scrolling | `crates/notagent-tui/src/components/editor.rs:414-425`, `2276-2392` |
| `get_editor_theme`, `get_markdown_theme`, `get_select_list_theme` | theme bindings | `theme.rs:2679-2732` |
| `update_editor_border_color` | bash-mode border colour | `interactive_mode.rs:8552-8560` |
| `FooterComponent` | footer | `components/footer.rs:343-629` |
| `Markdown` | markdown | `crates/notagent-tui/src/components/markdown.rs:202-1100` |
| `highlight_code_with`, `build_cli_highlight_theme`, `get_language_from_path` | syntax highlighting | `theme.rs:2500-2676` |
| `toggle_tool_output_expansion`, `toggle_thinking_block_visibility` | expand/hide toggles | `interactive_mode.rs:3558-3601` |
| `handle_event` | when rows appear, settle, indicator lifecycle | `na/modes/interactive/interactive_mode/events.rs:8-486` |
| `add_message_to_chat` | spacing between messages | `na/modes/interactive/interactive_mode/replay.rs:196-329` |
| `Theme::new`, `fg`, `bg`, `bold`… | ANSI emission, fallbacks | `theme.rs:896-1070` |
| `format_elapsed*` | durations | `theme.rs:522-554` |
| dark/light themes | colour values | `na/modes/interactive/theme/dark.json`, `light.json` |

---

## 16. Mapping decisions for notagent-lite's tool set

notagent-lite has pi's tools `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`; notagent's names
differ. Decisions taken for this specification:

| notagent-lite tool | Rendered as | notagent counterpart |
|---|---|---|
| `read` | explore entry `Read <basename> [Lx-y]` | `read` |
| `grep` | explore entry `Searched text <pattern>` | `grep` |
| `find` | explore entry `Searched files <pattern>` | `find_filesystem` |
| `ls` | explore entry `Listed <path or .>` | `ls` |
| `edit` | tool block `● Edit (<path>) +A -R` + diff | `patch` (shown `● Patch`) |
| `write` | tool block `● Write (<path>) +N` + added rows + info line | `write` |
| `bash` | tool block `● Bash ($ cmd) [E / T]` + preview + timing | `bash` |
| other / extension tools | generic tool block (4.4) | MCP / custom tools |

---

## 17. UNVERIFIED items

1. Exact syntax-highlighting token boundaries and colours: notagent uses its own highlighter
   (tree-sitter for the bash command line; highlight.js-style scopes elsewhere). The scope→key table
   is exact; how a given snippet tokenises in notagent-lite's highlighter may differ.
2. LaTeX-to-Unicode and Mermaid rendering inside markdown (notagent features) — not specified.
3. The default bash timeout shown in `[E / T]` for notagent-lite (notagent: 600 s → `10m`); if
   notagent-lite's bash has no timeout, what to print is a notagent-lite decision.
4. Whether the `(ctrl+o to collapse)` row appears for successful `write`/`edit` depends on whether
   the result text is non-blank (4.4, 11).
5. Footer mode label: notagent always has an active mode (`manual` by default, [observed]);
   notagent-lite presumably has none, so the label is omitted.
6. Fullscreen-mode details (scrollbar hover behaviour, search highlighting) are not specified
   beyond 1.1.
7. The exact wording of tool error texts (e.g. edit "could not find" messages) comes from the tools
   themselves, not the UI.

## Session goals

The `goal` extension’s status ends the footer’s location row (section 7.1), under the model and
after the session name. It is not repeated among the extension status rows on the left. It
shows `Pursuing goal (…)`, `Goal paused (/goal resume)`, `Goal stalled (/goal resume)`,
`Goal unmet (… tokens)`, `Goal abandoned`, or
`Goal achieved (…)`. A running goal without a token budget displays elapsed active run time.
The footer updates when its visible text changes.

The model’s three tools display the title **Goal**. The call line reads `get`,
`create: <first 60 objective graphemes>` or `update: <status>`. The collapsed result displays
the resulting status, `No goal is currently set.` or the tool error text. Expanding the tool shows its JSON result. Errors use the existing tool error treatment.

The continuation, budget, and edit messages each render as one dim transcript row. Their labels
are `Goal continued`, `Goal budget reached`, and `Goal objective updated`.

Bare `/goal` adds a summary notice. `/goal edit` opens the prefilled editor headed `Edit goal`
with the prompt `Type a goal objective and press Enter`. `Replace goal?` previews the new
objective and offers `Replace current goal` or `Cancel`. `Resume paused goal?` shows the
restored objective and offers `Resume goal` or `Leave paused`. The goal specification lists
the command behavior and the full model context. [Goal specification](goal.md)
