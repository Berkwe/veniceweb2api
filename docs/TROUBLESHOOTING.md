# Troubleshooting

Work through the list in order; most problems are auth or OpenCode config, not the protocol.

**First step, always:**

```sh
node src/doctor.mjs
tail -40 ~/.config/opencode/venice-web/proxy.log
```

`doctor` checks node, the session file, the running proxy and the OpenCode provider. The log line for every request looks like this - if you see `->` but no `<-`, the upstream call is failing:

```
2026-12-17T00:00:00.000Z -> deepseek-v4-1-flash-1214 • 4 msgs • 11 tools [edit,glob,…] • stream=true
2026-01-01T00:00:02.000Z   <- tools: read({"path":"a.txt"})
```

---

## The model answers but never calls tools

Symptom: the model says things like *"the tools are not available / Tool not found"* although OpenCode listed them.

1. Look at the log: `<- no tools • text: …` means the model ignored the envelope.
2. `VENICE_WEB_DEBUG=1` + restart, then read `~/.config/opencode/venice-web/debug.log` - it contains every raw model reply and whether it parsed.
3. If the raw text *is* an envelope and still does not parse, you found a parser bug: the envelope scanner lives in `src/lib/emulate.mjs` (`extractEnvelopes`), with tests in `test/emulate.test.mjs`.
4. If the raw text is prose, the model is not following the contract: switch models (`venice-web/qwen-3-8-27b` and `venice-web/zai-org-glm-5.2` are the most obedient in testing) or tighten `TOOL_PROMPT`.

## Chat request failures

Match the response header `x-request-id` to the log entry with the same `req` value. Look for `request failed stage=...` before the HTTP completion line. A successful model listing only confirms local availability. The local `/health` endpoint reports the latest observed chat outcome in `lastChat`, including its timestamp. Before the first request it is null. A failed chat sets `ok` to false until a subsequent chat succeeds. Checking health does not contact the model.

| Status or stage | Meaning and next step |
| --- | --- |
| 401 | The session is unavailable or authentication was rejected. Check sign-in on the proxy host. |
| 403 with `challenge` | The upstream service explicitly requested interactive verification. Open Venice in a browser and follow its instructions. |
| 403 with `access_denied` | The service returned an HTML denial without an explicit challenge header. Check normal browser access. Contact the provider if the denial persists. |
| 429 | Rate limited. Allow time before making another request. |
| 502, 503, 504 | Check the named upstream service or connection. A temporary failure can occur with a valid account. |

The `identity` and `token` stages identify failures during sign-in preparation. The `inference` stage identifies a rejected model request. A dropped tool call with `valid_calls=1` means one other call passed validation. Only the client can confirm its execution.

`curl exited with code 26` ("error encountered when reading a file") on Linux means an old copy of the proxy that passed headers over `/dev/fd/3`; update it.

Logging out of venice.ai in the browser invalidates `__client` - sign in again, then rerun the login command.

## `no usable session yet` right after install

The login command opens a browser window for you, so there is nothing to prepare:

```sh
node src/login.mjs                          # opens a browser, waits, then stores the cookie
node src/login.mjs --browser brave          # same, in a browser of your choice
```

Sign in to venice.ai in that window and close it - the cookie is read from the
throwaway profile afterwards, your own profiles are untouched.

When there is no display (a server, a container), read the cookie out of your
browser instead: copy the `__client` value (or the whole Cookie header) from a
clerk.venice.ai request and pass it in.

```sh
node src/login.mjs --cookie "__client=…" --ua "Mozilla/5.0 (…) Chrome/… Safari/537.36"
```

The `--ua` must look like the browser that owns the cookie; generic user agents can trigger Cloudflare.

## Model missing from `/models` in OpenCode

```sh
node src/sync.mjs            # rewrite the provider entry
```

Then check `~/.config/opencode/opencode.json` contains `provider.venice-web` with `options.baseURL` pointing at your port. If you run OpenCode with a project-level `opencode.json`, run `sync --config ./opencode.json` too.

## Port already in use

```sh
lsof -nP -iTCP:3456 -sTCP:LISTEN
VENICE_WEB_PORT=4000 node src/proxy.mjs
```

Remember to rerun `sync` after changing the port, or set `VENICE_WEB_PORT` for both the service and `sync`.

## Streaming feels "chunky"

Expected: with tool emulation the whole message is buffered, parsed, and then replayed. Non-tool requests could stream live - a small change in `openaiChunks` - but then a half-written envelope would flash in the UI first.

## Service problems

macOS:

```sh
launchctl list | grep venice-web
launchctl kickstart -k gui/$(id -u)/ai.opencode.venice-web
tail -f ~/.config/opencode/venice-web/proxy.log
launchctl bootout gui/$(id -u)/ai.opencode.venice-web     # stop
```

Linux:

```sh
systemctl --user status ai.opencode.venice-web
systemctl --user restart ai.opencode.venice-web
journalctl --user -u ai.opencode.venice-web -f
```

## Tracking slow or missing tool calls

Run `node scripts/report-requests.mjs 1000` from the checkout. The Windows launcher writes structured diagnostics by default. Other launchers can enable them with `VENICE_WEB_DIAGNOSTICS=1`. Add `--json` to include all counters. The summary uses the last 1,000 valid entries across the current log and its rotated copy.

| Observation | Interpretation |
| --- | --- |
| High `mappedMs` | Time from request arrival through reading and translating the body. Check the size of the history. |
| High `headersMs` | Includes local preparation, any catalogue lookup and the upstream wait. Both DeepSeek V4.1 Flash models skip the catalogue lookup. |
| Early `firstReasoningMs`, late `firstTextMs` | Thinking started before answer text arrived. A model can also omit reasoning deltas. |
| Late `firstVisibleMs` | Tool responses are buffered until the proxy can check them. For non-streaming requests this measures when the complete answer is ready. |
| High `judgeMs` | Time spent checking answers after a tool result, summed per request that used the judge. |
| `dropped` or `repaired` | Counts individual calls over all attempts. A dropped call may be recovered by a retry or have a valid parallel sibling. |
| `recoveryFailed` | Requests with unresolved formatting, tool or loop problems. A normal HTTP status alone cannot establish task correctness. |
| `model_availability` with 403 | The live catalogue did not confirm free access for a model that uses the preflight. Both DeepSeek V4.1 Flash models now use the provider response directly. The JSON report groups these cases by `credits_required`, `inactive`, `not_listed` or `unknown`. |

Timing columns use successful requests with the corresponding measurement. Times are in milliseconds. Diagnostic lines omit prompts, tool arguments and replies. Keep raw debug and console logs private.

## A turn produces no output and the session looks frozen

Symptom: the assistant message ends with nothing in it (`content: []`, `finish: stop`,
no error), so the client shows no answer and the session appears to stop. Asking
`cevap?` may produce another blank turn.

Cause: the model sometimes replies with an empty envelope,
`{"content":"","tool_calls":[]}`. Forwarded as-is, that is an assistant turn with
no parts at all.

The proxy handles it (0 blank turns over a 24-turn reproduction):

* an empty reply is detected and retried with a reminder that says the content was
  empty (`empty reply, retrying...` in the log),
* a retry may only replace the first answer when it is actually better
  (`preferAnswer`), so a blank retry cannot overwrite a good reply,
* if every attempt is blank, the proxy reports a 502 error.

While waiting for headers or data, streaming requests receive a keepalive every 15 seconds. Once a stream has started, a late failure arrives as an SSE error with a status and no `[DONE]` marker. Look for that event even when the initial HTTP status was 200.

If you still see it, check the log for the reason and open an issue with the raw
reply (`VENICE_WEB_DEBUG=1`, then `debug.log`).

## The session stops mid-task

Symptom: the assistant says what it is about to do (in any language) or lists the
remaining steps, and the turn ends with `tool_calls: []`, so the session looks
finished while half the work is open.

The proxy decides this without reading the words. The envelope carries a `status`;
`continue` without a tool call is retried at once. Any other answer that follows a
tool result is checked by the judge, a second model call that reads the request,
the last tool outputs and the reply. If it says the turn stopped early or skipped a
failed tool output, the reply is retried with a reminder sent as a *user* message.
Watch it in the log:

```
  ~ judge: stopped_early (promises to run the tests but calls no tool)
  ~ judge: stopped early, retrying...
  ~ retry improved the reply
  <- tools: shell(...)
```

A long task that ends with "the tools are not responding / Tool not found" while the
earlier tool calls clearly worked is Venice's own agent loop: the model called a tool
with native function calling, Venice could not run it and fed back "Tool not found".
The proxy stops such a response after 3 internal steps and asks again:

```
  ~ venice tool loop stopped after 4 steps (native calls: bash, read)
  ~ venice tool loop, retrying...
```

`VENICE_WEB_DEBUG=1` writes every attempt, its step count and the native call names
to `debug.log`.

The same judge catches the opposite slip: the work is done but the answer only says
so ("tamamlandı", "results are in report.md") without the values you asked for. That
is `missing_result`, retried with a reminder to state the results:

```
  ~ judge: missing_result (says the report was written but never states the top region)
  ~ judge: result missing, retrying...
  ~ retry improved the reply
```

DeepSeek V4.1 Flash variants check their own replies by default. Other chat
models use `qwen3-5-35b-a3b` for that step. Set `VENICE_WEB_JUDGE_MODEL` to
override the choice or `VENICE_WEB_JUDGE=0` to turn it off. A judge failure or
timeout keeps the original reply. When reporting a problem, share a redacted
example and the timing counters.

## Raw JSON or `｜DSML｜` tags in an answer, or `Invalid arguments for tool`

The model's envelope was malformed: an unclosed object, an `arguments` object closed
too early, or DeepSeek's native tool markup. The proxy repairs these by structure
(see docs/PROTOCOL.md §4.6), checks every call against the tool's schema, and
retries when a call names an unknown tool or misses a required argument
(`invalid tool call (...)` / `unreadable envelope` in the log). If a new shape
slips through, capture it with `VENICE_WEB_DEBUG=1` and add it to
`test/fixtures/real-replies.mjs`.

## `there is no tool named "pwsh" / "read" / "shell"` in a Code Mode session

This is a tool-name mismatch, not a Venice failure. A Code Mode session offers a
single runner (`run_code`, or `execute` in older OpenCode builds); the shell/read
tools exist only *inside* it as `tools.pwsh`, `tools.read`, and so on. The proxy's
prompt used to say every tool is called directly "not inside `execute`", so models
put those nested names into `tool_calls`. The proxy then rejected the whole reply,
retried twice with the same wording (about 40 s per retry), and finally showed
`Proxy rejected invalid tool calls ...`.

Current behaviour: the prompt distinguishes direct tools from a code runner, name
matching is case-insensitive, `pwsh`/`powershell` map to `shell` when that tool is
offered, and an unusable call is dropped without discarding a valid `run_code`
call beside it. If the log still shows the message, the model is ignoring the
available-tools list: copy the request with `VENICE_WEB_DUMP=req.json`, check
`mapping.request.systemPrompt.instructions`, and open an issue with the model ID.

### `run_code: missing required argument "code"`

The model wrote the script as a bare string (`"arguments": "<script>"`), which
`buildCall()` can only wrap as `{ content: "<script>" }`, or it filled only
`description`. The proxy moves a bare payload into the tool's single required
argument when `content` is not a declared property, so the call runs without a
retry. If the reply genuinely omits `code`, the retry reminder names the missing
argument and, when that retry itself falls into Venice's native loop, the next
reminder explains the native loop too instead of repeating the same request.

## `400 String must not contain null bytes`

A NUL byte (`\x00`) reached the request. It usually comes from reading a binary file: `grep -a`, `cat` or `tail` on a `.db`, `.pyc`, binary or app bundle puts NUL bytes into a tool result, they land in the stored session, and every later request of that session carries them.

The web endpoint tolerates NUL bytes in messages and tool results but rejects them in the system prompt, where the message is:

```
String must not contain null bytes   (path: ["systemPrompt","instructions"])
```

The proxy already fixes this for you:

* it repairs a request body that contains a raw control byte before parsing it, and
* it replaces NUL bytes in the outgoing payload, logging `scrubbed N NUL byte(s)`.

So a NUL byte in the session is harmless for `venice-web`. For **other** providers, install the plugin once:

```sh
./install.sh --with-nul-plugin
# or: cp packaging/opencode-nul-sanitizer.ts ~/.config/opencode/plugins/
```

To keep the tool output clean in the first place:

```sh
grep -a "pattern" file | tr -d '\000'
strings -a file | grep "pattern"
tail -5 file | tr -d '\000'
```

## `400 Invalid request body` from Venice

The web client shipped a new schema. Try:

```sh
VENICE_WEB_MIDDLEFACE=0.1.9999 node src/proxy.mjs      # bump the version header
VENICE_WEB_CLERK_VERSION='?__clerk_api_version=2026-01-01&_clerk_js_version=7.0.0' node src/proxy.mjs
```

The error body names the offending field/path; compare it with `docs/PROTOCOL.md` §2.

## `temperature`/`top_p`/`max_tokens` are ignored

By design - the web endpoint does not support them. Map what matters through model choice and `reasoning_effort` variants instead.

## Uninstall

```sh
./install.sh --uninstall          # keeps your session file
./install.sh --uninstall --purge   # removes the session too
```

## Reporting a bug

Include: platform, node version, `doctor` output, the log lines around the failing request, and (with secrets redacted) `VENICE_WEB_DUMP=/tmp/req.json` output. Do not paste `session.json` publicly - it contains a live cookie.
