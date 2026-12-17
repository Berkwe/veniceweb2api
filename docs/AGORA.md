# DeepSeek with Agora and DeepSeek Harness

The proxy handles two common configurations. Standard mode sends individual tools. Programmatic tool calling (PTC) exposes a single `run_code` tool with a nested SDK.

## History and recovery

For DeepSeek requests with `run_code`, the proxy keeps the latest four tool results in full, plus recent calls within an approximate 8,192 character budget. Older consecutive, matched single calls and results become chronological excerpts. Long groups retain their first record and recent records with an explicit gap marker. The client still has the original history. The model can miss details from the middle of an old result or omitted group. Re-read the relevant file or restore full history for tasks that require exact old outputs.

Set `VENICE_WEB_TOOL_CHARS=0` to disable history compaction. A larger positive value keeps more history. The same value sets the per-group archive budget, with a 2,048 character minimum. This is a soft budget. Instructions, user messages, assistant notes, parallel calls and unmatched results are preserved.

With automatic tool choice, a complete answer marked `done` immediately after a user message can finish on the first attempt on any model. After a tool result the judge still runs by default. Missing unconstrained string descriptions on otherwise complete `run_code` calls get an explicit placeholder. Missing code still triggers recovery. Repeated native `run_code` attempts are bounded even in thinking mode. A cut inside a tool argument triggers recovery before dispatch.

See the [December stability report](STABILITY-2026-12-17.md) for both DeepSeek V4.1 Flash models, long histories, multi-step tasks, failure cases and local load tests.

## Measuring a running proxy

Run the following command from the repository root. It makes 60 real requests, beginning with 1,011 synthetic messages. It never executes model-generated JavaScript.

```sh
node scripts/bench-agora.mjs http://127.0.0.1:3463/v1 60 504
```

The third argument counts initial call/result pairs. Set `BENCH_LINES` to vary result length, `BENCH_MODEL` for the model ID and `BENCH_MODES=off,adaptive,high` to rotate reasoning settings. The service can return zero reasoning characters even when thinking is enabled.

Each JSON line reports elapsed milliseconds. `headers` measures the HTTP response start. `first` measures the first nonempty content or tool call. `total` includes stream completion. `ok` checks the finish reason, one tool call, expected code, a remembered project identifier in the description and the SSE end marker. Failed rounds set a nonzero exit status. Compare complete runs using the same arguments. They include network and provider variation.

Proxy logs include the request ID, mapped request size, reasoning mode, number of archived results, upstream headers, first upstream text per attempt and completion. All times are relative to the start of the incoming request. Keep logs private because existing tool and response previews may contain conversation content.

## Local validation on 14 December 2026

The model was `deepseek-v4-1-flash-1017`. The reference proxy used the request path at `e17cca8`. All times below are milliseconds measured by the client through stream completion, including failed rounds. The reference and optimized runs shared an upstream service. Concurrent traffic and provider load varied. These measurements do not establish an official API comparison.

| Workload | Old median | New median | Reduction | Old p95 | New p95 | Old correct | New correct |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 24 lines, staging | 2663 | 1424.5 | 46.5% | 3495 | 2280 | 60/60 | 60/60 |
| 24 lines, live | 2663 | 1547.5 | 41.9% | 3495 | 2226 | 60/60 | 60/60 |
| Live off | 2783.5 | 1522 | 45.3% | 3132 | 1954 | 20/20 | 20/20 |
| Live adaptive | 2652 | 1650.5 | 37.8% | 3495 | 2186 | 20/20 | 20/20 |
| Live high | 2619 | 1382.5 | 47.2% | 3293 | 2314 | 20/20 | 20/20 |
| 48 lines, live | 25619 | 1577.5 | 93.8% | 34086 | 2670 | 9/12 | 12/12 |
| Direct answer, 33 tools | 3972 | 1327 | 66.6% | 5435 | 3125 | 12/12 | 12/12 |

The 24-line and 48-line tests used 504 historical pairs. The 33-tool check alternated the two proxies and asked for an arithmetic answer with tools available. Its non-streaming requests tested the cost of redundant retries. The two 24-line rows use the same reference run.

The CLI exercise used `@deepseek-ai/dsh` version `0.2.2-rc.5` in a temporary project. Standard and PTC modes completed 12 tasks, including a run of 10 local test scripts. All 10 passed after the agent corrected a tie-breaking bug. In a separate task the agent read 12 files through 12 successive calls. It correctly accumulated the counts to 650 while old tool results were being compacted. The exercise used the CLI and synthetic history, without replaying a private mobile conversation.

All 12 large-history reference requests returned HTTP 200. Three did not satisfy the tool assertion, including two consecutive calls with swapped numbers. Failed responses were counted in timing and excluded from subsequent simulated tool results, so later histories diverged slightly. The optimized run passed all 12. The reduction applies to this workload and does not imply the same gain for short requests.
