# opencode-venice-web

**Use your signed-in Venice web account from OpenCode or another OpenAI-compatible client.**

The proxy uses the web chat service. Model availability and account limits are determined by Venice.

This project runs a tiny local proxy that talks to the *web app's own* endpoints (`clerk.venice.ai` for the session, `outerface.venice.ai` for inference) using the cookie your browser already has, and exposes the result as a normal OpenAI-compatible endpoint on `127.0.0.1`. Point OpenCode at it and the free web models become the backend.

```
OpenCode ──HTTP──> 127.0.0.1:3456  ──HTTPS + your session cookie──>  outerface.venice.ai
   │                 (this proxy)                                            │
   └── tools ────────────/v1/chat/completions ────────────────────────────────┘
                     venice.ai web models
```

- Uses the signed-in web session. Keep the local session file private.
- 25 chat model entries (DeepSeek, Qwen, GLM, Gemma, Aion, TEE-hosted variants).
- Tool calling works: OpenCode's `read`/`write`/`edit`/`shell`/`glob`/`grep` tools are emulated through a JSON envelope (see [docs/PROTOCOL.md](docs/PROTOCOL.md)).
- Images work: attach a screenshot in OpenCode and the model sees it, also while it works through tool calls.
- Zero runtime dependencies. Node 22+ and the system `curl` (preinstalled on macOS and most Linux distributions).

---

## Quick start

### Windows (PowerShell, no WSL)

Install **Node.js 22+**, Git and `curl.exe` (included in current Windows 10/11).
From a checkout, run:

```powershell
.\install.ps1 -Login -Default
.\start.ps1
```

The installer configures OpenCode from this checkout; it does not copy files,
install a Windows service or require administrator rights. Keep the checkout in
place. `start.ps1` runs in the foreground; stop it with **Ctrl+C**. Use another
PowerShell window for diagnostics:

```powershell
Invoke-RestMethod http://127.0.0.1:3456/health
node src/doctor.mjs
```

If PowerShell blocks local scripts, use a **process-only** policy in that window
(`Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass`), subject to your
organization's policy. Do not change the machine-wide policy.

**Windows sign-in is manual.** Automatic Chromium cookie extraction is not
supported because Windows uses DPAPI/App-Bound encryption. `login.ps1` asks for
the `__client` cookie from `https://clerk.venice.ai` (DevTools → Application →
Cookies) and the same browser's User-Agent (`navigator.userAgent` in Console).
Leave the User-Agent prompt blank to use the Windows Chrome 157 default, or
paste a custom value to override it. You must already be signed in at venice.ai.
The cookie prompt is hidden and
passes the value over stdin, not a command-line argument or shell history.
Never share the cookie or session file. Run `.\login.ps1` again when it expires.

Session files remain at `$HOME\.config\opencode\venice-web\session.json` unless
overridden by the documented environment variables. Windows session files and
temporary curl header files receive a current-user-only ACL before secrets are
written. No browser passwords or Windows encryption keys are read.

Custom port: `.\install.ps1 -Port 4000` followed by `.\start.ps1 -Port 4000`.
For environment overrides use PowerShell syntax, e.g.
`$env:VENICE_WEB_CURL = 'C:\Tools\curl\bin\curl.exe'`.
If Cloudflare rejects the Windows curl TLS fingerprint, try an up-to-date
OpenSSL build using that override; live upstream compatibility can vary.

### macOS / Linux

```sh
git clone https://github.com/Berkwe/opencode-venice-web.git
cd opencode-venice-web
sh install.sh --default
```

The installer copies the code to `~/.local/share/opencode-venice-web`, registers the provider in OpenCode and starts a background service with launchd or systemd where available. On first use, follow the sign-in steps it prints or add `--login` to sign in during setup.

Add `--with-nul-plugin` if you also use other providers from OpenCode (see [NUL bytes](#nul-bytes-and-400-invalid-request)).

Then **restart OpenCode** and pick a model such as `venice-web/deepseek-v4-1-flash-uncensored`.

Or without cloning:

```sh
curl -fsSL https://raw.githubusercontent.com/Berkwe/opencode-venice-web/main/install.sh | sh -s -- --default
```

> The `raw.githubusercontent.com` shortcut only works while the repository is **public**. For a private repo, use the `git clone` flow above (or any mirror you control).

Prefer doing it by hand? Three commands:

```sh
npm install -g .        # or run everything from the checkout with `node src/...`
venice-web-login        # interactive token/browser menu; stores session and syncs provider
venice-web-sync --default   # optionally set the default and title agent model
venice-web             # starts the proxy on 127.0.0.1:3456
```

Check everything is wired up:

```sh
node src/doctor.mjs      # or venice-web-doctor
curl -s 127.0.0.1:3456/health
```

---

### Connecting to a remote proxy

Use the address of your own proxy, including its API prefix. For example, run one of these from the checkout.

```sh
node src/sync.mjs --base-url https://proxy.example.org/team/v1
sh install.sh --no-service --base-url https://proxy.example.org/team/v1
```

On Windows, use `.\install.ps1 -BaseUrl https://proxy.example.org/team/v1`. Only the proxy host needs to sign in. Restrict access to the proxy to trusted clients.

Sync keeps saved remote URLs, including path prefixes, through upgrades, sign-in and migration from older provider settings. It updates both global `opencode.json` and `opencode.jsonc` when present. Use `--config PATH` or `OPENCODE_CONFIG` to update a single file. Use `--base-url http://127.0.0.1:3456/v1` to switch back to the local proxy. The standard HTTP loopback address follows `VENICE_WEB_PORT` on subsequent syncs.

### Fish installation

From this checkout, run `fish install.fish --default` for the standard install.
All `install.sh` flags work with Fish. For a manual LAN launch on Linux or
Termux, configure OpenCode on the same device for port 3463 and skip the service.

```fish
env VENICE_WEB_PORT=3463 fish install.fish --no-service
fish lan_start.fish
```

### LAN and local launchers (Linux and Termux)

From the checkout, run `bash lan_start.sh` in Bash or Fish. Fish also supports
`fish lan_start.fish`. The proxy runs in the foreground until Ctrl+C.
Use the printed LAN address on your client, for example `http://192.168.1.20:3463/v1`
with the placeholder API key `venice-web`. **Only use LAN mode on a trusted network.**
Anyone who can reach the port can use your account.

For loopback only, use `bash local_start.sh` or `fish local_start.fish` (port 3462).
To change ports, run `env VENICE_WEB_PORT=3464 bash lan_start.sh`.
The launchers leave existing processes running. On Windows PowerShell, the LAN
equivalent is `./start.ps1 -ListenAddress 0.0.0.0 -Port 3463`.

## How it works

| Step | Endpoint | Notes |
| --- | --- | --- |
| Session cookie | `venice.ai` cookie jar | long-lived Clerk `__client`, read straight out of the browser |
| Session JWT | `POST clerk.venice.ai/v1/client/sessions/<id>/tokens` | ~60 s lifetime, refreshed by the proxy, single-flight |
| Client attestation | `POST outerface.venice.ai/api/app/user/client_attestation/mint` | short-lived token, cached 5 minutes |
| Inference | `POST outerface.venice.ai/api/inference/chat/agents/ad-hoc` | newline-delimited SSE |
| Tool calls | emulated | the web endpoint does not accept OpenAI `tools` |

The proxy exposes:

| Route | Purpose |
| --- | --- |
| `GET /health` | liveness, signed-in account and active, allowed and rejected request counts |
| `GET /v1/models` | configured models and capabilities |
| `POST /v1/chat/completions` | streaming and non-streaming chat, with tool emulation |
| `POST /reload` | drop cached token/attestation (after re-login) |

Full details, including the exact request/response shapes and the tool-emulation protocol, are in [docs/PROTOCOL.md](docs/PROTOCOL.md).

---

## Models

Use `GET /v1/models` for the configured list. The list is static and works offline. It does not test your session. Run `node src/sync.mjs` after upgrading, then restart OpenCode.

The chat catalogue follows [CanArslanDev c523720](https://github.com/CanArslanDev/opencode-venice-web/tree/c523720) with this fork's DeepSeek IDs. The proxy uses the agent route for Flash Uncensored and GLM 5.3 Flash. Other chat models use classic, including NVIDIA Nemotron 3.5 Lightning 30B and DeepSeek V4.1 Flash (1214). A reported model mismatch ends the request. The last retry of a native tool loop can use classic for Flash Uncensored if the text fits its measured window and there are no images.

Flash 1214 uses `deepseek-v4-1-flash-1214`. The signed-in web catalogue on 2026-12-17 listed 1,000,000 context and 131,072 output tokens. The web route may read less. Requests for the retired 1017 ID return a migration hint.

Flash 1214 and Flash Uncensored use the inference response directly. The catalogue's `usesCredits` flag varied for 1214 during a single session. A separate check caused local 403 errors and added latency. Provider access or quota errors still propagate. Other chat models, including a separately configured judge, retain the preflight for an active, free catalogue entry. A local denial for those models has code `model_not_free`.

See the [DeepSeek 4.1 stability report](docs/STABILITY-2026-12-17.md) for the two Flash variants, long tasks, latency measurements and reproduction instructions.

The [independent coding comparison](docs/DEEPSEEK-AB-2026-12-17.md) reports 96 live runs across 12 npm packages. It separates the original CanArslanDev release from the additional comparison with one Flash 1214 catalogue entry.

The [0.1.5 release checks](docs/SPEED-2026-12-18.md) cover stream processing, concurrency, tool recovery and DeepSeek Harness. The [project goals](docs/HEDEFLER.md) list experiments deferred to a future release.

The [historical comparison](docs/GELISIM-2026-12-18.md) starts at 0.1.0 and separates local processing, live service latency and real coding tasks. Run `node scripts/bench-history.mjs` to check the current parser offline.

Connection setup gets at most two retries for DNS and connect errors. Rate limits end retries. Before SSE starts the proxy can return HTTP 429 or 504. After the first delta or heartbeat it sends an SSE error and closes without a success marker. Chat JSON bodies are limited to 64 MiB.

---

## Image generation and editing

The proxy also answers OpenAI's image routes with the free web image models:

```sh
# generate (default model z-image-turbo; size and n are optional)
curl -s 127.0.0.1:3456/v1/images/generations -H 'content-type: application/json' \
  -d '{"prompt":"a red bicycle against a blue wall","size":"1024x1024"}' \
  | python3 -c 'import sys,json,base64; open("out.png","wb").write(base64.b64decode(json.load(sys.stdin)["data"][0]["b64_json"]))'

# edit (multipart, like the OpenAI SDK sends it)
curl -s 127.0.0.1:3456/v1/images/edits -F image=@photo.png -F 'prompt=make the sky stormy'
```

| | models |
| --- | --- |
| generate | `z-image-turbo` (default), `krea-2-turbo`, `chroma`, `wai-illu` (anime) |
| edit | `firered-image-edit` (default), `qwen-edit-uncensored` |

- The prompt is used as written; the answer's `revised_prompt` is what the model actually got.
- Sizes from 256 to 2048 per side are accepted. Each model rounds to its own resolution and keeps the aspect ratio (`1792x1024` comes back as 1344x768).
- `n` up to 4 runs that many generations in parallel. Only `chroma` gives a different picture each time; `z-image-turbo` and `wai-illu` return the same picture for the same prompt.
- Edits take PNG, JPEG, WebP or GIF as a file or a base64 data URL; image URLs are not downloaded. `mask` is not supported: describe the change in the prompt.
- `response_format: "url"` returns a `data:` URL, because the proxy stores nothing.
- OpenAI model names (`dall-e-3`, `gpt-image-1`) get the default model.

## Commands

| Command | What it does |
| --- | --- |
| `node src/proxy.mjs` | run the proxy in the foreground |
| `node src/login.mjs` | interactive token/browser menu; stores the session and automatically syncs the OpenCode provider |
| `node src/login.mjs --token` | hidden token prompt (also on Termux/Windows); keeps the stored User-Agent unless `--ua` overrides it |
| `node src/login.mjs --menu` | explicitly show the sign-in menu |
| `node src/login.mjs --guided` | open a sign-in browser directly (macOS/Linux) |
| `node src/login.mjs --browser brave` | pick a browser explicitly for the guided sign-in |
| `node src/login.mjs --browser brave --profile Default` | skip the window and read an existing profile |
| `node src/login.mjs --cookie "__client=…" --ua "Mozilla/5.0 …"` | manual mode, e.g. on a machine with no display |
| `node src/sync.mjs` | add/update the OpenCode provider |
| `node src/sync.mjs --default` | also set `model` and `agents.title.model` |
| `node src/sync.mjs --base-url URL` | set the API endpoint in OpenCode |
| `node src/sync.mjs --remove` | remove the provider again |
| `node src/doctor.mjs` | diagnose node/session/proxy/config |
| `node src/doctor.mjs --probe-remote` | request the configured remote model list without credentials. The default check stays local. Use `--local` to diagnose the server on this computer. |
| `node scripts/report-requests.mjs` | summarize latency, failed tools, provider compactions and numeric caret protection from local diagnostics |
| `npm test` | offline tests including the parser, streaming, installers and proxy startup |
| `node test/smoke.mjs` | end-to-end smoke test against a running proxy |

`install.sh` also understands `--uninstall` (`--purge` deletes the stored session too).

If no session is stored yet, `install.sh` prints the exact sign-in steps at the end instead of leaving you with a proxy that answers 401. Pass `--login` to let it open the sign-in browser right away.

---

## Configuration

All environment variables are optional; the defaults are what the installer uses.

| Variable | Default | Purpose |
| --- | --- | --- |
| `VENICE_WEB_CONFIG_DIR` | `~/.config/opencode/venice-web` | session file and logs |
| `VENICE_WEB_SESSION` | `<config dir>/session.json` | session file path |
| `VENICE_WEB_PORT` | `3456` | proxy port |
| `VENICE_WEB_CHAT_ROUTE` | per model | force `classic` or `agent` for chat and judge requests during diagnosis. This disables cross-route fallback. |
| `VENICE_WEB_HOST` | `127.0.0.1` | proxy bind address |
| `VENICE_WEB_DEBUG` | off | write every raw model reply to `<config dir>/debug.log` |
| `VENICE_WEB_DUMP` | off | dump the last translated upstream request |
| `VENICE_WEB_TRANSPORT` | `auto` | client for the inference host: `auto` (curl when installed), `curl`, `fetch` |
| `VENICE_WEB_CURL` | `curl` | curl binary to use |
| `VENICE_WEB_CURL_TLS_ARGS` | auto | extra TLS flags for curl, space separated; auto is `--tlsv1.3` for an OpenSSL build (Linux) and nothing otherwise, empty sends none |
| `VENICE_WEB_STREAM_IDLE_MS` | `120000` | Maximum time between upstream chat reads in ms. Zero disables the idle timer. |
| `VENICE_WEB_HEADERS_TIMEOUT_MS` | `60000` | Maximum wait in ms for chat preparation and response headers per attempt. Once headers arrive only the stream and overall deadlines apply. Set `0` to disable this timer. |
| `VENICE_WEB_MAX_CONCURRENT` | `8` | Concurrent HTTP requests across chat and image endpoints per server. Excess requests return 503 with `Retry-After: 1`. Set `0` for no cap. |
| `VENICE_WEB_DIAGNOSTICS` | 1 in start.ps1, off elsewhere | Set to 0 to disable. Chat request IDs, model, route, timing, retries and status go to <config dir>/requests.jsonl. One backup at 5 MiB. No prompts or replies. |
| `VENICE_WEB_TIMEOUT` | `900000` | per-request upstream timeout (ms) |
| `VENICE_WEB_LOG_FILE` | LAN launcher uses `~/Desktop/agora-test.log` or `~/agora-test.log` without Desktop | Append console logs to this file. Set an empty value to disable. Logs can contain private text and tool arguments. |
| `VENICE_WEB_TOOL_CHARS` | `8192` | Soft character budget for [DeepSeek run_code history](docs/AGORA.md). Older results may be omitted. Set `0` for full history. |
| `VENICE_WEB_JUDGE` | on | `0` turns off the judge that checks whether a turn may end |
| `VENICE_WEB_JUDGE_MODEL` | same model for DeepSeek V4.1 Flash, `qwen3-5-35b-a3b` otherwise | Overrides the model that checks final answers after tool results. An empty string always selects the request's model. |
| `VENICE_WEB_JUDGE_TIMEOUT` | `45000` | judge timeout (ms); a late judge keeps the reply |
| `VENICE_WEB_MIDDLEFACE` | `0.1.1128` | `x-venice-middleface-version` header |
| `VENICE_WEB_CLERK_VERSION` | pinned | Clerk frontend API version query |
| `OPENCODE_CONFIG` | `~/.config/opencode/opencode.json` | config file `sync.mjs` patches |

---

## Security and privacy

- The session file (`~/.config/opencode/venice-web/session.json`, mode `600`) holds your Clerk cookie - treat it like a login token, keep it out of git.
- Only `clerk.venice.ai` and `outerface.venice.ai` are contacted (inference through the system `curl`; its headers go through a private `0600` file that is deleted as soon as curl has read it, so the token never appears in the process list); the proxy is bound to loopback by default. Anything that can reach it can use your Venice account, so do not expose the port publicly without thinking about it.
- No password is stored (unlike password-based proxies). Logging out of venice.ai in the browser invalidates the cookie; `/out` from the browser plus a fresh login fixes it.
- Requests leave your machine exactly as the web app would send them: same user agent, same headers, no extra telemetry.

---

## Limitations (read these)

- **Not the official API.** The web endpoints are undocumented and may change. `middleface` version headers are pinned to what the current web client sends.
- **Tool calls are emulated.** The proxy buffers a JSON reply and converts it to OpenAI `tool_calls`. Reasoning can still stream live. A required or named call that cannot be recovered produces a 502 error. Setting `parallel_tool_calls` to `false` restricts a reply to one call. The proxy checks required fields, top-level argument types, literal choices and simple closed schemas. Clients should validate the full schema and check the meaning of arguments before executing an action. See [the protocol](docs/PROTOCOL.md).
- **Sampling controls** depend on the route. Classic forwards `temperature`, `top_p` and output token limits. The agent route ignores them.
- **Access limits** depend on the signed-in account and provider. A streaming request can return an error event after HTTP 200. Check for a final `[DONE]` marker and handle the error event.
- **Images: what is sent.** The images of your latest message go to the model as images, on every step of the work they start. Images from earlier messages stay in the history as `[image]` and are not sent again. Only pictures inside the request (data URLs, which is what OpenCode sends) are used, up to 10 per message; the proxy never downloads an image from a URL.
- **Web session, not API route.** Anything that needs the official API surface (embeddings, video, `/responses`) still has to use `api.venice.ai` with an API key. Both can coexist in OpenCode - the installer only *adds* a provider.

### NUL bytes and `400 Invalid request parameters`

Reading a binary file with `grep -a`, `cat` or `tail` puts NUL bytes into a tool result, from there into the stored conversation, and from there into every later request. The web inference endpoint tolerates NUL bytes in most places but rejects them inside `systemPrompt` with `String must not contain null bytes`, which breaks that session for good.

The proxy handles this on its own, so `venice-web` needs no plugin:

* a request body with a raw control byte is repaired before parsing,
* every string in the outgoing payload is scrubbed (NUL becomes a space) and logged.

Installing `--with-nul-plugin` adds a small OpenCode plugin (`packaging/opencode-nul-sanitizer.ts`, copied to `~/.config/opencode/plugins/`) that does the same for **every other provider** you use from OpenCode. It is redundant for `venice-web` but the official Venice API has the same limit, so it is worth having if you switch providers per session. Use `/fix-nuls` style history cleanups as usual.

---

## Troubleshooting

Start with `node src/doctor.mjs`. Use `node scripts/report-requests.mjs 1000` for recent request timings, failures, dropped calls and retries grouped by model. Add `--json` for the complete set of counters. It reads only the structured diagnostic log and its rotated copy. The [stability report](docs/STABILITY-2026-12-17.md) includes the measured results and reproduction commands. See [troubleshooting](docs/TROUBLESHOOTING.md) for sign-in, port, model and tool issues.

Common ones:

```sh
node src/login.mjs                       # everything auth related
node src/sync.mjs                        # provider missing from /models
tail -f ~/.config/opencode/venice-web/proxy.log   # see each request and tool call
launchctl kickstart -k gui/$(id -u)/ai.opencode.venice-web   # macOS: restart the service
systemctl --user restart ai.opencode.venice-web               # Linux
```

## Claude Code skill: orchestrate OpenCode workers

`skills/opencode-orchestrator/` is a [Claude Code](https://claude.com/claude-code) skill that turns Claude into the **orchestrator** of OpenCode workers. Claude plans and splits the work into small tasks, hands each one to an `opencode run` worker (for example a free `venice-web/*` model through this proxy), and then verifies every result itself (tests, type checks, diffs) before it reports. A worker's "DONE" is treated as a claim, not a fact.

Install it once for your user, then start a new Claude Code session:

```sh
mkdir -p ~/.claude/skills
ln -s "$PWD/skills/opencode-orchestrator" ~/.claude/skills/opencode-orchestrator   # updates with git pull
# or copy it: cp -R skills/opencode-orchestrator ~/.claude/skills/
```

Use it from any git repository:

```
/opencode-orchestrator add input validation to the signup form and test it
```

Without a task it continues the backlog in `.orchestrator/STATUS.md` (or asks what to do). Claude asks for the worker model at the start of the session; set it yourself with `export ORCH_MODEL=venice-web/deepseek-v4-1-flash-uncensored`.

What the scripts guard against (each of these cost hours in real sessions):

| Script | What it does |
| --- | --- |
| `preflight.sh` | checks that `opencode`, `perl`, `node` and `git` exist, that the installed `opencode run` accepts every flag the scripts use (an unknown flag makes it print its help and **exit 0 without running**), and that the model is listed |
| `oc-run.sh` | one worker run: stdin closed (an open stdin pipe makes `opencode run` hang before the model is called), hard time limit, `--dir <repo>`, JSON event log; prints the session id, the number of real tool calls, tool errors and the final text |
| `code.sh` | a coding task that must change a list of files; compares content hashes before and after and nudges the **same session** when a promised file did not change |
| `ask.sh` | a research task that must end with a report file; nudges the same session until the file exists |
| `gate.sh` | after every group: running workers, the repository's own checks (`.orchestrator/gate.local.sh`, else `npm test`), changed files, leftover `zz-*` temp files |

Per repository, two optional files live in `.orchestrator/`: `gate.local.sh` (what proves the work there: tests, type checks, build) and `STATUS.md` (state and backlog between sessions, from `templates/STATUS.md`).

| Variable | Default | Meaning |
| --- | --- | --- |
| `ORCH_MODEL` | - (required) | worker model, `provider/model` |
| `ORCH_ROOT` | git top level | repository the workers run in |
| `ORCH_LIMIT` | `1500` | seconds per worker run before it is killed |
| `ORCH_RUNS` | `$TMPDIR/opencode-orchestrator/<repo>` | prompt files and JSON run logs |
| `ORCH_AUTO` | `0` | `1` passes `--auto` (approve everything not explicitly denied); off by default, so workers stay inside the repository |

The skill never commits or pushes, never reads credentials, and tells every worker the same. It needs `opencode`, `perl`, `node` and `git` on `PATH`.

---

## Related work

- [`despin/venice-ai-chat-proxy`](https://github.com/despin/venice-ai-chat-proxy) - password login, requires `wreq-js` for Chrome TLS fingerprints.
- [`weizsw/magpie-venice-web`](https://github.com/weizsw/magpie-venice-web) - the same idea as a Magpie plugin. Note that OpenCode v2 no longer loads the v1 plugin hook shape, so it does not drop into OpenCode unchanged.
- [`Parsa-Nasiri/venice-free-ai-chat`](https://github.com/Parsa-Nasiri/venice-free-ai-chat) - anonymous access with per-IP daily caps instead of an account session.

This project differs by: no runtime dependencies, cookie-only auth, an explicit tool-emulation protocol with reliability safeguards, and an OpenCode installer.

---

## License

[MIT](LICENSE). Not affiliated with Venice.ai.
