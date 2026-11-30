# Token-diet benchmark

Run commands from the worktree root with Node 22.19 or later. The runner materializes each deterministic fixture in a temporary directory under this worktree and copies it to a clean working directory. It removes Herdr's three hook variables, closes stdin, defaults to `openai-codex/gpt-6.2-sol` with the CLI’s thinking settings, and writes one JSONL row per invocation. Run the same task and replica ID once per configuration. Run serially, alternating which configuration goes first.

```sh
node bench/token-diet/run.ts off dist/cli.js boundary 1 results.jsonl --experimental=
node bench/token-diet/run.ts batched dist/cli.js boundary 1 results.jsonl --experimental compactPrompt
node bench/token-diet/report.ts results.jsonl off batched
```

The optional `--experimental <name,name,...>` argument enables exactly those features in the child process. Use `--experimental=` for a reproducible all-off baseline. Omit the option to use saved settings or to measure an older CLI. The JSONL row records the supplied list. Supply an optional provider and model after the results path to choose a different model. [Feature names and risks](../../docs/spec/experimental.md)

| Task | Acceptance check |
| --- | --- |
| boundary | Adjacent, overlapping, contained and disjoint bookings |
| noisy | Signed padded integer imports and malformed fields after a 900-line audit |
| refactor | Two callers share an implementation, confirmed by substituting its export in the disposable copy |
| lookup | Exact active queue traced through 129 fixture data files |
| decoder | Multibyte UTF-8 split at every boundary and a final incomplete sequence |
| dedupe | First item for each key, with object identity, NaN and undefined |
| pagination | Empty and zero-valued cursors, null termination and cycle detection |
| pointer | Escaped separators, empty property names and inherited properties |
| flags | Explicit false, inheritance and unknown flags |
| clock | Unsigned wrap, including a forward distance larger than a signed integer |
| telemetry, routing | Two independent 28-module contract migrations, with per-module verification, boundary examples and a requested regression suite |

The two migrations target sessions above 25 requests. Their typical live length remains unmeasured until full-run approval. The acceptance script is materialized outside the working copy after the model exits. The private comparison cases survive edits to the fixture tests. The fixture hash covers the prompt, starting sources and checker.

Tokens sum uncached input, cache read, cache write and output. Provider output includes reasoning. Input cost is uncached input + 0.1 × cache read + 1.25 × cache write. All JSONL journals beneath the run's session directory contribute assistant responses, side-usage records and legacy compaction/branch-summary usage. A failed automatic check still contributes its metered usage. Incomplete or unmatched pairs are flagged. Default print mode has no title request. Model calls made by custom external tools without journaling cannot be reconstructed from the CLI logs.

The full comparison reports sums across matched replicas per task, every task with higher input cost, the overall pass count and tasks that went from all passes to all failures.
