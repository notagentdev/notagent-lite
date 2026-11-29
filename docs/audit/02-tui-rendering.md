# A2 — pi-tui differential rendering and interactive mode

## Dependency decision

**Vendor a small, pinned patch of `@earendil-works/pi-tui@1.6.0` for the interactive product.** The unchanged release can overwrite the wrong main-screen row after a width overflow, erase existing shell scrollback on a height-only resize, corrupt literal pasted text, and turn a fragmented Kitty key release into typed characters. The minimum correctness patch covers TUI-01 through TUI-04. Include the CSI scanner fix in TUI-05 if the host accepts general ANSI input. Default to fullscreen with a fixed composer and scoped transcript, and keep regular mode behind its resize and geometry tests. The workload fixes in TUI-06 through TUI-12 can be implemented independently. Keep pi's coding-agent presentation out of the vendored package.

**Evidence.** Source references are relative to [TUI source](https://github.com/earendil-works/pi/tree/c11a73b/packages/tui/src/) or [interactive source](https://github.com/earendil-works/pi/tree/c11a73b/packages/coding-agent/src/modes/interactive/) as indicated by the finding. The checked-in TUI manifest gives version 1.6.0 and Node >=22.19.0. I installed the published release in a disposable directory and exercised its public exports on macOS with Node 26.0.0, using a recording terminal and `@xterm/headless@5.5.0` for screen and scrollback checks. Findings based on source inspection are labeled accordingly. Native Windows and real terminal image behavior were outside the runtime verification. [Package manifest](https://github.com/earendil-works/pi/blob/c11a73b/packages/tui/package.json), [npm release metadata](https://registry.npmjs.org/@earendil-works%2fpi-tui/1.6.0).

## Findings

### TUI-01 — Major — Main-screen overflow corrupts row accounting

- **Evidence.** `tui-main-screen.ts:266`–`306` writes the initial or full frame without a width guard. The differential loop checks width only for rewritten rows at `tui-main-screen.ts:492`–`556`. Built-in Markdown permits fixed margins plus a minimum one-cell body at `components/markdown.ts:379`–`381`, `458`–`479`. Editor can add a fake cursor past a full one-cell line at `components/editor.ts:527`–`540`, `600`–`617`. The wrapper can emit an indivisible wide grapheme at `utils.ts:1083`–`1105`.
- **Reproduced.** At five columns the initial lines `["123456", "b"]` occupy three physical rows. Updating to `["short", "b"]` leaves the visible rows `["12345", "short", "b", ""]`. At width one, the shipped Markdown with one column of padding returned `" x "`, the shipped Editor returned a two-cell middle row, and wrapping `界` returned visible widths 0 and 2. An overwide changed row can also stop the TUI and throw.
- **Minimal fix.** Apply one cell-aware clipping policy to every non-image output line before full and partial rendering and clamp hardware cursor columns to the drawable grid, then make Markdown and Editor fit padding, cursor, and unfit graphemes within the supplied width.

### TUI-02 — Major — Regular resize erases pre-existing terminal scrollback

- **Evidence.** `tui-main-screen.ts:281`–`289`, `342`–`364`, `454`–`459`. Any width change, most height changes, a change above the previous viewport, and optional clear-on-shrink all share a replay path that emits ED3.
- **Reproduced.** With `prior` and `shell` preceding a five-row transcript, changing the terminal from 5×4 to 5×5 emitted ED3 and removed both pre-existing rows from xterm's history while replaying the transcript. Termux already has a distinct height-change path.
- **Minimal fix.** Remove ED3 from ordinary recovery, use a resize-aware visible repaint when screen coordinates can be reconciled, and define explicit handling for reflow or offscreen edits that may leave old output in scrollback. Terminal scrollback has no general random-access rewrite API, so use fullscreen when the application needs to edit historical rows.

### TUI-03 — Major — Editor resolves literal paste-marker text as another paste

- **Evidence.** `components/editor.ts:1107`–`1121`, `1315`–`1332`, `1381`–`1394`. Expansion performs one global replacement per registered ID against the accumulating result. Marker recognition relies on the visible string and ID.
- **Reproduced.** Paste 1,001 `A` characters followed by literal `[paste #2]`, then paste 1,001 `B` characters. The expanded draft has 3,003 characters because the `B` payload is included twice and the literal marker disappears. Submission uses the same expansion path. A literal marker matching an active ID in the draft also has the same textual representation as a generated marker.
- **Minimal fix.** Represent generated markers as tracked spans with opaque identity and expand those spans in a single pass over the original draft, so pasted and typed literals round-trip verbatim.

### TUI-04 — Major — Split Escape plus Kitty release leaks protocol text

- **Evidence.** `stdin-buffer.ts:209`–`257`, `420`–`440`, `terminal.ts:248`–`283`, `tui.ts:1277`–`1287`, `components/editor.ts:1003`–`1012`. The special case for two ESC characters looks ahead only within the current chunk. The focused-component release filter needs an intact sequence.
- **Reproduced.** One chunk containing `ESC ESC [27;1:3u` emits a lone Escape and one Kitty release. Splitting the same stream immediately after the second ESC instead emits the ESC pair followed by the individual printable characters `[27;1:3u`.
- **Minimal fix.** Emit the first Escape and retain the second as a pending prefix when the pair ends a chunk, then parse the continuation or time out to Escape and cover every chunk boundary in a test.

### TUI-05 — Minor — ANSI width scanner can consume ordinary text

- **Evidence.** `utils.ts:326`–`374`, `555`–`557`, `586`–`600`. The CSI scanner searches for any later `m/G/K/H/J`, even after the actual CSI final byte.
- **Reproduced.** `visibleWidth("\x1b[?25lHello")` returns 4 for five visible cells because the scanner treats `H` as the terminator. This also affects consumers of `extractAnsiCode` and is relevant when measuring or slicing text decorated with controls beyond SGR. Output components should emit text, styling, and supported metadata only.
- **Minimal fix.** Tokenize CSI parameter, intermediate, and final bytes and stop at the true final byte. Strip cursor and terminal-mode controls at the host's plain-text boundary.

### TUI-06 — Minor — One regular-screen diff span repaints unchanged rows

- **Evidence.** `tui-main-screen.ts:367`–`394`, `492`–`521`. Changed indices are represented as a single first/last range.
- **Reproduced.** Changing the first and last rows of a six-row visible region emitted a clear and rewrite for unchanged middle content. This can happen when a status row and the composer update together. The published renderer kept the change on the partial path.
- **Avoidance.** Group dirty rows into runs and choose between repositioning and merging by cost, preserving the existing append and image-placement logic.

### TUI-07 — Major — Steady-state frame cost grows with transcript length

- **Evidence.** `tui.ts:393`–`412`, `470`–`472`, `1583`–`1592`, `1639`–`1644`. Regular mode renders, maps, normalizes, compares, and recollects image IDs over the document at `tui-main-screen.ts:266`–`279`, `367`–`394`, `620`–`626`. Fullscreen constructs a fixed-height frame with a reusable cache at `layout.ts:75`–`87`, `143`–`174`, `398`–`430`, but content requests invalidate inter-frame reuse at `tui.ts:1152`–`1166`, `tui-alt-screen.ts:1705`–`1737`. The interactive transcript is a scroll view over the shared document, including the chat container, in `chat-viewport.ts:22`–`44` and `interactive-mode.ts:1059`–`1084`.
- **Scenario from source.** Each rendered assistant delta still calls every mounted transcript child's `render` through the container. Cached leaves often return immediately, and an unchanged container can return its previous array. A changed tail can reflatten the whole document, even in fullscreen when the terminal receives only a few changed rows. Coalescing means these are per-frame costs, with several events potentially contributing to one frame. Pure scroll requests can reuse output.
- **Avoidance.** Keep historical entries outside the mounted render tree, store finalized rows in indexed chunks, and render a bounded visible window plus overscan and dirty tail. For fullscreen, make viewport offset, follow-end, selection, and search use the same row index so virtualization does not change their semantics.

### TUI-08 — Major — Active Markdown re-lexes the whole changed source

- **Evidence.** `components/markdown.ts:323`–`335`, `355`–`381`, `394`–`425`. Interactive wiring is in `interactive-mode.ts:3715`–`3747`, `components/assistant-message.ts:123`–`172`, and `components/markdown-transform.ts:3`–`16`.
- **Scenario from source.** Appending a few characters to a long Markdown slot changes the normalized source key, so the next render transforms and lexes the entire slot and assembles every block's lines. Weak caches can reuse tokens for identical source and reuse styling and wrapping for stable blocks without reference definitions. Pi's assistant component keeps Markdown objects by slot, but clears and rebuilds the child list on every delta and calls `setText` even on unchanged slots, clearing their final line cache. The streaming flag is a transform input, so a final update may legitimately invalidate unchanged text.
- **Avoidance.** Batch presentation updates to the frame, track each slot's source revision and transform inputs, and cache finalized blocks with conservative fallback to a whole-source parse for cross-block constructs such as reference links.

### TUI-09 — Major — Editor undo and input accumulators have no size budget

- **Evidence.** `undo-stack.ts:7`–`21`, `components/editor.ts:1218`–`1231`, `1381`–`1390`, `2133`–`2143`; `stdin-buffer.ts:305`–`314`, `348`–`375`, `413`–`440`. The Unicode width cache is explicitly bounded to 512 entries at `utils.ts:50`–`52`, `376`–`383`. The Markdown token and block caches use weak references, with one strong final output per mounted instance.
- **Scenario from source.** During a long unsent edit, repeated undo groups retain full cloned snapshots of the draft and paste map. An unfinished bracketed paste keeps its payload until the terminator or clear. A recognized terminal reply prefix also bypasses the timeout and keeps accumulating until terminated or cancelled.
- **Avoidance.** Bound undo by retained bytes and entries, cap paste and reply accumulators with deterministic discard-to-delimiter or reset behavior, and keep durable transcript storage outside render caches.

### TUI-10 — Major — Async terminal output ignores backpressure

- **Evidence.** `terminal.ts:550`–`558`, `tui-main-screen.ts:12`–`19`, `66`–`71`, `282`–`308`, `tui-alt-screen.ts:413`–`432`, `1758`–`1808`. `ProcessTerminal.write` drops the stream's return value. Main-screen chunking limits the size of each string write, and alternate-screen exit replay concatenates the document into one string. Node documents asynchronous Windows TTY output and the stream drain contract. [Node process I/O](https://nodejs.org/api/process.html#a-note-on-process-io), [Node writable streams](https://nodejs.org/api/stream.html#writablewritechunk-encoding-callback).
- **Scenario from source.** A slow Windows terminal can consume less than a large replay or a sequence of streaming frames produces. Writes continue queuing, increasing memory and delaying visible interaction. Fullscreen exit can also build a transcript-sized string before submitting the write. This was not measured on Windows.
- **Avoidance.** Gate frame emission and replay on drain, retain only the newest pending model state under backpressure, keep terminal control writes ordered, and chunk or skip fullscreen exit replay through the documented stop option.

### TUI-11 — Minor — Public StdinBuffer Buffer path corrupts fragmented UTF-8

- **Evidence.** `stdin-buffer.ts:322`–`341` converts isolated high bytes into legacy Alt sequences and decodes each other Buffer independently. `terminal.ts:207`–`217`, `274`–`283` use Node's UTF-8 string stream on the default path.
- **Reproduced.** Feeding the two UTF-8 bytes of `é` as separate Buffer objects emitted `ESC C` and `ESC )` rather than `é`. This matters to a host wiring a byte-oriented terminal adapter.
- **Avoidance.** Use a persistent UTF-8 decoder before `StdinBuffer.process` or fix its Buffer path and make legacy eight-bit Meta an explicit protocol option.

### TUI-12 — Minor — Interactive event handlers duplicate projection work and state

- **Evidence.** `interactive-mode.ts:3699`–`3747`, `3751`–`3790`, `3824`–`3837`; `components/assistant-message.ts:31`–`45`, `123`–`137`; `components/tool-execution.ts:174`–`182`, `196`–`209`, `281`–`333`. Mode switching captures state, remounts existing components, and rebinds listeners at `interactive-mode.ts:990`–`1033` through the proxy in `tui-renderer.ts:52`–`80`.
- **Scenario from source.** `streamingMessage` and the component's `lastMessage` retain aliases to the live event message. Each assistant delta rebuilds presentation and walks tool calls, including unchanged ones. Tool arguments already defer expensive rendering until a frame, while each partial result calls `updateDisplay` immediately and may rebuild extension UI even when several results are superseded before paint. The fullscreen layout shares component instances with regular mode, so the two modes do not maintain independent transcript models.
- **Avoidance.** Use one message/tool model keyed by ID and revision with per-component presentation caches, batch expensive partial-result formatting per frame, and keep renderer-specific focus and scroll state in the view.

## Verified behavior and coverage limits

- Normal split bracketed paste with both delimiters fragmented emitted one paste event and preserved the trailing key. `ProcessTerminal` rewraps that event for the editor. Raw Escape timing is configurable with `PI_TUI_ESC_TIMEOUT` and has an SSH-specific default. `stdin-buffer.ts:348`–`410`, `terminal.ts:142`–`159`, `273`–`283`.
- Fullscreen cleared stale rows after replacing a multi-row document with one short row in xterm. Its diff uses absolute row positioning and final clipping, and normally skips unchanged rows. Regular mode has a dedicated deletion path and can recover with a replay if remaining rows are above the previous viewport. `tui-alt-screen.ts:1726`–`1737`, `1778`–`1813`, `tui-main-screen.ts:404`–`451`.
- Windows has a native VT-input helper invoked after raw mode, a Shift+Enter normalization path, and synchronous emergency restoration. If the helper is unavailable, the source explicitly documents loss of Shift+Tab distinction in the fallback case. That is a conditional compatibility limit, with no native run here. `terminal.ts:207`–`237`, `404`–`440`, `534`–`547`, `native-platform.ts:28`–`57`.

## Unverified suspicions

- Mixed-protocol duplicate suppression drops the next raw matching code point after an unmodified Kitty printable event, even in a separate chunk. The byte trace `CSI 97u` then `a` dropped the latter in the package probe. Whether a supported terminal emits that sequence for two distinct keystrokes requires a real trace. `stdin-buffer.ts:193`–`199`, `444`–`452`.
- Termux height-only handling retains relative main-screen cursor accounting while relying on terminal resize behavior. IME cursor drift through keyboard open, close, and simultaneous shrink needs a real Termux test. `tui-main-screen.ts:250`–`264`, `349`–`355`, `634`–`659`.
- Kitty placement eviction and overlay occlusion depend on whether the terminal stores images in cells or in a separate layer. Xterm's text-only simulation cannot verify real Kitty, Ghostty, or WezTerm behavior. `tui-alt-screen.ts:474`–`502`, `1734`–`1798`.
- Windows Terminal and conhost need checks for resize timing, Shift+Tab and Shift+Enter, right-click paste, and terminal restoration through suspend or exit. The platform branches alone do not establish a failure. `terminal.ts:204`–`237`, `404`–`440`, `481`–`547`, `tui-alt-screen.ts:169`–`199`.

## Host API for 1.6.0

Everything below is imported from `@earendil-works/pi-tui`. `TUI` is a TypeScript interface. Construct a concrete renderer and mount the root before starting it.

```ts
const terminal = new ProcessTerminal()
const ui: TUI = new TuiMainScreen(terminal, showHardwareCursor, logDirectory)
// Fullscreen uses:
// new TuiAltScreen(terminal, showHardwareCursor, logDirectory, options)

const editor = new Editor(ui, editorTheme, { paddingX: 1 })
editor.onSubmit = submitPrompt
ui.addChild(editor)
ui.setFocus(editor)
ui.start()
// On orderly shutdown, drain the input before handing the terminal back.
await terminal.drainInput()
ui.stop()
```

| Area | Signature and contract |
| --- | --- |
| Terminal | `new ProcessTerminal()` owns process stdin/stdout. A custom `Terminal` supplies `start(onInput: (data: string) => void, onResize: () => void): void`, `stop(): void`, `drainInput(maxMs?: number, idleMs?: number): Promise<void>`, `write(data: string): void`, `columns`, `rows`, and `kittyProtocolActive`. It also supplies `moveBy(lines: number)`, `hideCursor()`, `showCursor()`, `clearLine()`, `clearFromCursor()`, `clearScreen()`, `setTitle(title: string)`, `setProgress(active: boolean)`, and `setProgramStatus(status: ProgramStatus)`, all returning `void`. Optional `restoreOnExit(before: string, after: string): void` supports synchronous emergency cleanup. Deliver one decoded key sequence or a complete bracketed paste per input callback. |
| Mode and lifecycle | `new TuiMainScreen(terminal: Terminal, showHardwareCursor?: boolean, logDirectory?: string)` has `mode === "regular"`. It uses the main buffer and terminal scrollback. `new TuiAltScreen(terminal: Terminal, showHardwareCursor?: boolean, logDirectory?: string, options?: TuiAltScreenOptions)` has `mode === "fullscreen"`. It enters the alternate buffer and owns scrolling, mouse, selection, and search. Both expose `start(): void`, `stop(options?: { preserveScreen?: boolean }): void`, and `addChild(component)`, `removeChild(component)`, `clear()`. In fullscreen, `stop({ preserveScreen: true })` leaves the alternate buffer and restores the main buffer without replay. Default fullscreen stop replays the final document onto the main screen. Regular preserve-screen stop skips the final cursor advance for a handoff. |
| Fullscreen layout | `setLayoutRoot(root: Component \| undefined): void` takes precedence over implicit child rendering, with `isViewportTUI(tui)` available for feature detection. For a fixed composer use `new VStack([{ component: new ScrollView(transcript, { follow: "end", primary: true }), basis: 0, grow: 1, minSize: 1 }, { component: composer, basis: "auto", shrink: 1 }])`. The concrete renderer provides `scrollBy(lines: number)`, `scrollToTop()`, `scrollToBottom()`, `resetTextSelection()`, and `getScreenLines(): string[]`. Its options include `mouse`, `wheelScrollLines`, `copyOnSelect`, `copySelection`, `openUrl`, search styles, and `scrollToEndIndicator`. Direct `render(width)` returns document lines, while `getScreenLines()` returns the last composed viewport. |
| Component and focus | `render(width: number): readonly string[]` returns one row per string within the allocated cell width. `invalidate(): void` clears render-derived state. Optional `handleInput(data: string): void` gets focused input. Optional `handleMouse(event: TuiMouseEvent): TuiMouseEventResult \| undefined` handles normalized fullscreen pointer events. `setFocus(component: Component \| null): void` updates an optional `Focusable.focused: boolean`. Call `requestRender()` after an explicit focus change. Emit `CURSOR_MARKER` at the insertion cell while focused and use `renderFakeCursor(text: string): string` for a drawn caret. `setShowHardwareCursor(enabled: boolean)` controls visibility. `wantsKeyRelease` opts into releases and `capturesViewportInput` lets a focused component claim fullscreen navigation keys. |
| Overlays | `showOverlay(component: Component, options?: OverlayOptions): OverlayHandle`. Options cover `width`, `minWidth`, `maxHeight`, `anchor`, `offsetX`, `offsetY`, `row`, `col`, `margin`, `visible(columns, rows)`, and `nonCapturing`. Sizes and coordinates accept cells or a percentage where typed as `SizeValue`. A visible capturing overlay takes focus by default. The handle has `hide()`, `setHidden(boolean)`, `isHidden()`, `focus()`, `unfocus({ target }?)`, `isFocused()`, and `getBounds(): OverlayBounds \| undefined`. Use handles for ownership and removal. `hideOverlay()` removes the last inserted entry even if explicit focus reordered visibility. |
| Scheduling and invalidation | `requestRender(force?: boolean): void` coalesces scheduled content frames with a 16 ms minimum interval between ordinary frames. `renderNow(force?: boolean): void` runs synchronously while started. Force resets the terminal diff baseline and can repaint the screen. A component's `invalidate()` clears its own render caches, and containers should propagate it. `ui.invalidate()` visits mounted roots and overlays. Invalidate affected cached data before scheduling and use a new immutable result array when rows change. `fullRedraws` measures full redraw decisions. `setClearOnShrink(enabled: boolean)` changes the regular-mode policy, default false. |
| Editor and Markdown | `new Editor(ui: TUI, theme: EditorTheme, options?: EditorOptions)`, with `EditorTheme = { borderColor: (s: string) => string, selectList: SelectListTheme }` and options `paddingX?`, `autocompleteMaxVisible?`. Set `onSubmit?: (text: string) => void`, `onChange?: (text: string) => void`, and `disableSubmit` as needed. Use `getText(): string` for the displayed draft, `getExpandedText(): string` for its full value, `setText(text: string)`, `insertTextAtCursor(text: string)`, `addToHistory(text: string)`, and `setAutocompleteProvider(provider: AutocompleteProvider)`. The submit callback receives trimmed expanded text after the editor resets. Markdown uses `new Markdown(text: string, paddingX: number, paddingY: number, theme: MarkdownTheme, defaultTextStyle?: DefaultTextStyle, options?: MarkdownOptions)` and `setText(text: string)`. |
| Input and width | `matchesKey(data: string, keyId: KeyId): boolean` matches legacy and extended encodings. `parseKey(data: string): string \| undefined`, `isKeyRelease(data: string): boolean`, and `isKeyRepeat(data: string): boolean` support raw inspection. `decodeKittyPrintable(data: string): string \| undefined` can decode release sequences too, so filter releases in direct callers. Use `getKeybindings().matches(data, action)` for configurable actions. `addInputListener(listener: (data: string) => { consume?: boolean, data?: string } \| undefined): () => void` installs an interception hook and returns its disposer. Cell helpers include `visibleWidth(text)`, `truncateToWidth(text, width, ellipsis?)`, `sliceByColumn(text, start, length, strict?)`, and `wrapTextWithAnsi(text, width)`. |

API references include `index.ts:42`–`80`, `84`–`120`, `158`–`196`; `terminal.ts:86`–`139`; `tui.ts:124`–`158`, `193`–`219`, `267`–`337`, `540`–`589`, `1046`–`1068`, `1126`–`1209`; `tui-alt-screen.ts:169`–`199`, `265`–`350`, `413`–`437`, `512`–`525`; and `components/editor.ts:375`–`442`, `1103`–`1158`, `1381`–`1394`. The upstream guides describe component and layout integration. [TUI README](https://github.com/earendil-works/pi/blob/c11a73b/packages/tui/README.md), [coding-agent TUI guide](https://github.com/earendil-works/pi/blob/c11a73b/packages/coding-agent/docs/tui.md).

## Design rules for notagent-lite's UI layer

- Use fullscreen for application-owned transcript navigation and a fixed composer. Route redirected output around the interactive renderer.
- Keep one authoritative message and tool model. Key presentation caches by identity, revision, width, and theme or transform inputs.
- Index transcript rows and render the viewport plus a bounded margin. Keep search and selection coordinates tied to that index.
- Batch model deltas before building Markdown and tool output. Handle an explicit stream-end revision even when the text is identical.
- Return immutable row arrays and keep old array identity for unchanged output.
- Enforce cell width at the frame boundary and exercise one-column rendering, wide graphemes, and cursor placement.
- Use supported inline styles and sanitize control sequences in plain transcript content before layout.
- Treat generated paste markers as structured editor state and preserve literal pasted text.
- Bound paste, reply, undo, and render-cache retention by size as well as count where applicable.
- Exercise split escape, paste, and UTF-8 input at every boundary, including delayed ESC and Kitty release handling.
- Reserve full redraws for geometry or state recovery. Preserve existing shell scrollback.
- Keep renderer ownership exclusive while interactive and wait for output drain during terminal handoff.
- Test both modes with a headless terminal and verify Windows Terminal, Termux, and graphics behavior on their native surfaces.
