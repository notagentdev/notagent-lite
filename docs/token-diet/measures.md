# Token-diet measures

The three cache-guarded switches matched or improved on `main` for both total tokens and input cost in their worst-case simulator workloads. Four repeated reads saved 28,506 tokens, the largest absolute saving among the retained examples. The historical smoke checkpoint predates these changes. [Baseline](baseline.md) · [TD1 smoke](smoke.md)

## Isolated measurements

`thenRun` and `packOutputs` are on by default, the other eight experiments are off. Toggle features in `/experimental` and start a session with `/new`, or set individual booleans in settings, for example `{"experimental":{"shellPreview":true}}`. For an isolated process, pass `--experimental shellPreview` or a comma-separated list. Use `--experimental=` to disable every feature for that process. A new session records the effective selection, including a CLI override, for later resume. [Command and feature reference](../spec/experimental.md)

Each on run enables only the named switch. Both runs use the real session runtime, tools and Anthropic adapter against the local simulator. Tokens sum uncached input, cache writes, cache reads and output across every request. Input cost weights the first three categories at 1, 1.25 and 0.1. Temporary path lengths can shift the estimates slightly. [Scenarios](../../test/cache/phase3.test.ts) · [Billing model](../../test/cache/anthropic-simulator.ts)

| Switch | Case and required outcome | Requests off → on | Tokens off → on | Input cost off → on |
| --- | --- | ---: | ---: | ---: |
| `compactPrompt` | Best · sum four independent files, batching when instructed | 5 → 2 | 28,004 → 11,189 | 9,246.55 → 7,551.25 |
| `compactPrompt` | Guidance ignored · sum the same files sequentially with a read-only tool set | 5 → 5 | 23,899 → 23,839 | 7,891.90 → 7,872.10 |
| `compactPrompt` | Exact rule needed · identify the fold action, ID, file reader and cache consequence | 1 → 1 | 6,395 → 6,384 | 7,965.00 → 7,951.25 |
| `compactPrompt` | Worst · verify a file repeatedly with a read-only prompt near the cache minimum | 7 → 7 | 7,361 → 7,361 | 1,957.65 → 1,957.65 |
| `leanMutations` | Best · confirm four large writes and four replacements | 9 → 9 | 226,653 → 226,493 | 65,306.70 → 65,249.30 |
| `leanMutations` | Exact facts needed · verify the path, two replaced blocks and the error from reapplying the edit | 4 → 4 | 48,973 → 48,953 | 21,757.60 → 21,746.40 |
| `leanMutations` | Worst · same facts for a small write and edit | 4 → 4 | 4,954 → 4,954 | 1,949.05 → 1,949.05 |
| `unchangedReads` | Best · verify all 480 records on four reads using the visible original | 5 → 5 | 53,650 → 25,144 | 28,684.00 → 9,442.45 |
| `unchangedReads` | Worst · return the exact one-character file on each read | 3 → 3 | 3,524 → 3,524 | 1,704.85 → 1,704.85 |

Shortening a cacheable prefix can raise cost. With unconditional prompt shortening, the read-only boundary case moved the first request from 1,029 to 1,019 tokens. That missed the simulated Sonnet minimum of 1,024 and raised session input cost from 1,957.65 to 2,856.25. The three measures now require at least 16,384 UTF-16 units of retained text at or before the change. At four units per estimated token this covers the simulator’s largest cache minimum of 4,096. This deliberately forgoes some savings on smaller inputs.

- **Compact prompt.** Unchanged system sections must cover the minimum. Only the built-in preamble and general rules can shrink. The shorter rules retain concision and clear paths, tell the model to batch independent calls, and wait for results needed by later calls. The tool declarations retain their full instructions, preserving the cache breakpoint at the end of the tool list. The large-instruction scenarios supply this repository’s architecture document verbatim on both sides.
- **Lean mutations.** A write can shorten its success confirmation when the content argument covers the minimum. An edit can do so when a replacement’s old or new text covers it. Both forms convey success and the path. Edits also convey the block count. The journal retains the UI diff and failures retain their full diagnostics.
- **Unchanged reads.** The runtime reads the requested range and checks its content against an earlier visible result. The pointer identifies the earlier read by path, offset and optional limit, which survive provider changes. It uses a pointer only if the earlier full text covers the minimum and the pointer is shorter. A structural history change rebuilds the index. A payload hook that can remove the referenced text receives full results.

## Restored experiments

Earlier isolated simulations measured the following savings when the task could use the preview, reminder or recovery pointer directly.

| Switch and workload | Requests off → on | Tokens off → on | Input cost off → on |
| --- | ---: | ---: | ---: |
| `shellPreview` · Eight long logs | 9 → 9 | 183,299 → 46,733 | 63,776.00 → 15,203.10 |
| `searchPreview` · Three wide listings | 4 → 4 | 8,067 → 6,334 | 5,459.90 → 3,211.90 |
| `repeatBreaker` · Retry a missing file until the eighth-call reminder | 19 → 9 | 29,598 → 14,354 | 5,185.95 → 3,918.10 |
| `pruneOutputs` · Partially fold a session with older large results | 15 → 15 | 397,437 → 359,609 | 135,502.10 → 120,831.10 |

Two later experiments, measured the same way on 2026-12-25:

| Switch and workload | Requests off → on | Tokens off → on | Input cost off → on |
| --- | ---: | ---: | ---: |
| `thenRun` · Ten changes, each checked by a command | 21 → 11 | 50,541 → 29,351 | 9,318.00 → 7,435.75 |
| `packOutputs` · Four large reads, each followed by five small steps | 25 → 25 | 339,258 → 105,622 | 58,388.95 → 36,368.55 |
| `packOutputs` · One large result, needed in full again after it was packed | 9 → 10 | 56,742 → 32,322 | 13,556.60 → 11,515.80 |

The scripted model uses `then_run` for every check. A model that ignores the parameter pays only for its
declaration. [Packing in a long session](../cache-hit-rate.md#packed-results)

### Live runs with DeepSeek

`cline-pass/deepseek-v4.1-flash-1017` ran three tasks on 2026-12-25, two valid runs per configuration. All 20 valid
runs passed the acceptance check. Three further runs ended early on the provider's rate limit (429) and were
repeated. Values are means of two runs. Requests exclude the ones the provider refused. Input cost uses the weights above.

| Task | Configuration | Requests (each run) | Tokens | Input cost |
| --- | --- | ---: | ---: | ---: |
| review | off | 35, 34 | 651,376 | 96,268 |
| review | `thenRun` | 25, 24 | 508,236 (−22 %) | 83,533 (−13 %) |
| review | `packOutputs` | 24, 34 | 285,050 (−56 %) | 65,473 (−32 %) |
| review | both (the default) | 23, 28 | 280,691 (−57 %) | 62,306 (−35 %) |
| telemetry | off | 66, 14 | 892,038 | 127,803 |
| telemetry | `thenRun` | 41, 39 | 763,860 | 105,834 |
| telemetry | `packOutputs` | 66, 31 | 914,243 | 120,022 |
| routing | off | 41, 67 | 1,129,434 | 142,096 |
| routing | `thenRun` | 36, 14 | 529,677 | 82,482 |
| routing | `packOutputs` | 32, 63 | 1,241,423 | 154,848 |

- **review** asks for ten 9,500-character modules to be read in full and one fault fixed in each. It was written for
  this comparison and is not part of `bench/token-diet`. The runs of one configuration lie close enough to compare.
  Packing alone replaced 9 and 10 results, and the model never read an original again.
- **telemetry and routing** show no effect that can be told from chance. Runs of the same configuration differ by up to
  a factor of 3.6 in tokens, because the model batches its work differently each time. Nothing was packed in them.
- With `thenRun` alone the model used `then_run` in five of six runs, 10 to 32 times each. The cheapest routing run did not use it, so its
  saving does not come from the switch.

The following workloads needed the omitted output or additional polls.

- `shellPreview` and `searchPreview` each hid a needed middle line. Even granting one targeted `grep` on the spool, shell tokens rose from 3,845 to 5,350 with two later requests, and from 23,449 to 25,240 with fifteen. Input costs rose from 2,874.20 to 3,058.30 and from 4,932.75 to 5,145.45. Search rose from 4,024 to 5,207 tokens while cost edged down from 3,001.10 to 2,999.20. All three comparisons include every later request. If the shell log cannot be saved, the result includes the head, tail and save error.
- `pruneOutputs` removed the sole visible copy of a 12,591-character result after a partial fold. Restoring it to a file and reading it took two extra requests, increasing tokens from 178,346 to 182,403 and cost from 48,981.80 to 49,548.75.
- `repeatBreaker` added reminders to six legitimate, changing polls. Tokens rose from 7,393 to 8,462. Comparing results would fix that case, but three legitimately identical samples still triggered a reminder, raising tokens from 3,981 to 4,078 and cost from 4,112.00 to 4,233.25. A later changed result can also arrive after twelve identical polls. If the model requests a thirteenth batch, the host refuses it and makes one more request with tool choice set to none. Print mode displays that reply. A provider that still sends a tool call or returns no text produces a visible error.

## Removed switches

- `readPage` required five calls for 480 lines that `main` returned in one. Total tokens rose from 7,096 to 21,610 and input cost from 7,531.75 to 9,094.95.
- `batchCalls` became part of `compactPrompt`. Ignoring the former standalone instruction increased tokens from 5,868 to 5,988 and cost from 1,944.95 to 1,984.55.

## Earlier-turn reasoning

The TD1 adapter replay used pi-ai 1.6.0 on 12 historical journals. Earlier turns accounted for 98,227 of 847,403 estimated visible thinking tokens across repeated inputs (11.6%), or 1.56% of 6,309,790 attributed input tokens.

- **Codex Responses, `gpt-6.2-sol`.** Of 45 requests, 25 had multiple user turns and four contained earlier reasoning. Eight replayed items matched journal IDs, with 40 estimated visible tokens and 34,832 bytes of serialized encrypted fields.
- **Cline Pass Chat Completions, `deepseek-v4.1-flash-1017`.** Of 197 requests, 46 had multiple user turns and 31 contained earlier reasoning. Local payload comparisons attributed 429 fields or detail items to earlier reasoning, with 98,187 estimated visible tokens and about 106,067 four-character units including wire metadata.

Four old Codex reasoning blocks appeared in messages with paired function-call IDs. Codex can send a delta with a previous response ID over WebSocket. The journals establish what the adapters reconstructed. Actual historical network bytes, encrypted-token billing and the quality effect of removing reasoning remain unknown. Production retains the reasoning.

## TD3 offline verification

The build and type check passed. Biome checked all 47 changed TypeScript files. The 463 targeted tests in 33 files passed, including comparisons of the all-off prompt, tool results and request projection against their ordinary code paths. The benchmark forwarding check used an argument-capture process. All provider tests used fixtures or a local simulator.

```sh
npm run build
npx tsc --noEmit
npx biome check bench/token-diet/run.ts src/agent/{loop,repeat-breaker,tools,types}.ts src/cli/{args,main}.ts src/config/{experimental,index,settings,settings-validation,types}.ts src/core/{create,fold-host,generation,pruned-outputs,request-projection,run-host,runtime,session-experiments,tool-catalog,workspace}.ts src/fold/tool.ts src/modes/interactive/{app,commands}.ts src/tools/{find,fs/search-output,grep,ls,output/index,output/shell-preview,shell/tool,types}.ts src/ui/{chrome/footer,dialogs/settings-selector}.ts test/cache/{phase3.test,restored-measures.test,session,token-diet.test}.ts test/cli/{args,host}.test.ts test/config/settings.test.ts test/modes/interactive/commands.test.ts test/token-diet/{bench,defaults,measures,phase3}.test.ts
mkdir -p .scratch
TMPDIR="$PWD/.scratch" TMP="$PWD/.scratch" TEMP="$PWD/.scratch" npx vitest run test/token-diet/{bench,defaults,measures,phase3}.test.ts test/cache/{chr,phase3,restored-measures,token-diet}.test.ts test/agent/loop.test.ts test/config/settings.test.ts test/core/{declaration-cache,fold,prompt-transcript,r14,recovery,run,session}.test.ts test/resources/system-prompt.test.ts test/fold/tool.test.ts test/tools/{bash,edit,find,grep,ls,powershell,read,write}.test.ts test/tools/output/output.test.ts test/cli/{args,host}.test.ts test/modes/interactive/commands.test.ts test/ui/{chrome,dialogs/selectors}.test.ts
git diff --check
```

## Historical TD2 verification

The build and type check passed. Biome checked 32 TypeScript files. All 262 targeted tests in 22 files passed. TD2 used no live model runs. The measurements establish simulator results for the listed workloads. Live task quality and the original 60% reduction target remain unmeasured for this version.

```sh
npm run build
npx tsc --noEmit
npx biome check src/agent/{loop,tools,types}.ts src/config/{settings-validation,token-diet,types}.ts src/core/{fold-host,generation,read-history,request-projection,run-host,tool-catalog,workspace}.ts src/fold/tool.ts src/resources/{system-prompt,types}.ts src/tools/{edit,find,grep,ls,read,types,write}.ts src/tools/{fs/search-output,output/index,shell/tool}.ts test/cache/{metrics,phase3.test,session,token-diet.test}.ts test/resources/system-prompt.test.ts test/token-diet/phase3.test.ts
mkdir -p .scratch
TMPDIR="$PWD/.scratch" TMP="$PWD/.scratch" TEMP="$PWD/.scratch" npx vitest run --silent=false test/cache/{phase3,token-diet,chr}.test.ts test/token-diet/phase3.test.ts test/agent/loop.test.ts test/config/settings.test.ts test/core/{fold,run,recovery,prompt-transcript,declaration-cache,r14}.test.ts test/resources/system-prompt.test.ts test/tools/{read,write,edit,bash,powershell,find,ls,grep}.test.ts test/tools/output/output.test.ts
git diff --check
```
