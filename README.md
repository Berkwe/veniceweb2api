# veniceweb2api

**Turn your signed-in Venice.ai web account into a local or LAN OpenAI-compatible API endpoint.**

Use Venice.ai web models from OpenCode, Agora, or any OpenAI-compatible client without spending API credits.

This project runs a lightweight local proxy that talks to the *web app's own* endpoints (`clerk.venice.ai` for the session, `outerface.venice.ai` for inference) using your browser session cookie, and exposes a standard OpenAI-compatible API on `127.0.0.1` (or your LAN).

```
Client / OpenCode ──HTTP──> 127.0.0.1:3456  ──HTTPS + session cookie──>  outerface.venice.ai
        │                    (veniceweb2api)                                     │
        └── tools ──────────/v1/chat/completions ────────────────────────────────┘
                              venice.ai web models
```

- **Zero runtime dependencies**: requires only **Node.js 22+** and system `curl`.
- **25 chat model entries**: DeepSeek (V4.1 Flash Uncensored & Flash 1214), Qwen, GLM, Gemma, Aion, NVIDIA Nemotron, and TEE-hosted variants.
- **Tool calling**: emulates OpenAI tool calls (`read`, `write`, `edit`, `shell`, `glob`, `grep`, etc.) through a structured JSON envelope with reliability safeguards (see [docs/PROTOCOL.md](docs/PROTOCOL.md)).
- **Vision & image generation**: supports image attachments in chat plus `/v1/images/generations` and `/v1/images/edits`.
- **Cross-platform**: Linux, macOS, Android (Termux), and native Windows (PowerShell, no WSL required).

> The proxy uses the Venice.ai web chat service. Model availability and account limits are determined by Venice. Keep your local session file private.

---

## Requirements

- **Node.js 22+** (`node -v`)
- **curl** (preinstalled on macOS, most Linux distros, and Windows 10/11)
- **Git**
- A signed-in **venice.ai** account

---

## Installation & Setup

### Linux / macOS

Clone the repository and run the installer:

```sh
git clone https://github.com/Berkwe/veniceweb2api.git
cd veniceweb2api
sh install.sh --default
```

Or install directly without cloning first:

```sh
curl -fsSL https://raw.githubusercontent.com/Berkwe/veniceweb2api/main/install.sh | sh -s -- --default
```

> The `raw.githubusercontent.com` shortcut works while the repository is public. For a private fork, use `git clone`.

What `install.sh` does:
- Copies the code to `~/.local/share/veniceweb2api`
- Registers the `venice-web` provider in OpenCode (`--default` also sets it as the default model)
- Starts a background service via `launchd` (macOS) or `systemd --user` (Linux) when available
- Pass `--login` to sign in during installation, or `--no-service` / `--no-sync` to skip those steps
- Pass `--with-nul-plugin` if you also use other providers in OpenCode (see [NUL bytes](#nul-bytes-and-400-invalid-request))
- Uninstall later with `sh install.sh --uninstall` (add `--purge` to also delete your stored session)

#### Manual install (without `install.sh`)

```sh
git clone https://github.com/Berkwe/veniceweb2api.git
cd veniceweb2api
npm install -g .            # optional; or run directly with `node src/...`
node src/login.mjs          # sign in and store session
node src/sync.mjs --default # optional: configure OpenCode
node src/proxy.mjs          # start proxy on http://127.0.0.1:3456
```

---

### Android (Termux)

1. Install dependencies in Termux:

```sh
pkg update && pkg install -y nodejs git curl
```

2. Clone the repository:

```sh
git clone https://github.com/Berkwe/veniceweb2api.git
cd veniceweb2api
```

3. Sign in with your Venice.ai `__client` session cookie (see [Manual cookie sign-in](#manual-cookie-sign-in)):

```sh
node src/login.mjs --token
```

4. Start the proxy:

```sh
# Localhost only (127.0.0.1:3462)
bash local_start.sh

# Or expose on your trusted LAN (0.0.0.0:3463)
bash lan_start.sh
```

Both scripts automatically call `termux-wake-lock` when available and run in the foreground until `Ctrl+C`. Override the port with `VENICE_WEB_PORT=3464 bash local_start.sh`.

---

### Windows (PowerShell, no WSL)

Install **Node.js 22+**, **Git**, and ensure `curl.exe` is available (included in Windows 10/11).

```powershell
git clone https://github.com/Berkwe/veniceweb2api.git
cd veniceweb2api
.\install.ps1 -Login -Default
.\start.ps1
```

- `install.ps1` configures OpenCode directly from the cloned folder without copying files, installing a service, or requiring administrator rights. Keep the cloned directory in place.
- `start.ps1` runs in the foreground (stop with **Ctrl+C**). For LAN access on a trusted network, run `.\start.ps1 -ListenAddress 0.0.0.0 -Port 3463`.
- Custom port: `.\install.ps1 -Port 4000` followed by `.\start.ps1 -Port 4000`.
- If PowerShell blocks local scripts, allow them only for the current window:
  `Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass`
- If Cloudflare rejects the built-in Windows `curl.exe` TLS fingerprint, point to an OpenSSL curl build:
  `$env:VENICE_WEB_CURL = 'C:\Tools\curl\bin\curl.exe'`

Check health from a second PowerShell window:

```powershell
Invoke-RestMethod http://127.0.0.1:3456/health
node src/doctor.mjs
```

---

### Fish shell

From the cloned checkout:

```fish
fish install.fish --default
```

All `install.sh` flags work with `install.fish`. For a manual LAN launch on Linux or Termux without a background service:

```fish
env VENICE_WEB_PORT=3463 fish install.fish --no-service
fish lan_start.fish
```

For loopback only, run `fish local_start.fish` (port `3462`).

---

## Authentication (Sign-in)

Session credentials are saved to `~/.config/opencode/venice-web/session.json` (mode `0600`, or current-user-only ACL on Windows).

### Interactive sign-in (macOS / Linux)

```sh
node src/login.mjs
```

Opens an interactive menu where you can either launch a guided browser login, read an existing Chromium/Brave/Firefox profile, or paste your token manually.

### Manual cookie sign-in (Termux, Windows, headless servers)

Automatic Chromium cookie decryption is not supported on Windows (DPAPI/App-Bound encryption) or headless environments. Use manual token login instead:

1. Sign in to [venice.ai](https://venice.ai) in your browser.
2. Open DevTools (`F12`) → **Application** (or **Storage**) → **Cookies** → `https://clerk.venice.ai`.
3. Copy the value of the `__client` cookie.
4. Optionally copy your browser's User-Agent by running `navigator.userAgent` in the DevTools Console.
5. Run:
   - Linux / macOS / Termux: `node src/login.mjs --token`
   - Windows PowerShell: `.\login.ps1`
   - Non-interactive CLI: `node src/login.mjs --cookie "__client=YOUR_VALUE" --ua "Mozilla/5.0 ..."`

The interactive token prompt hides input and passes the cookie via stdin so it stays out of shell history. Run login again whenever your session expires.

---

## Usage with OpenAI-Compatible Clients

Once running, point any OpenAI-compatible client (OpenCode, Agora, Continue, Cline, Open WebUI, curl, Python/JS OpenAI SDKs, etc.) at the proxy:

- **Base URL**:
  - `http://127.0.0.1:3456/v1` (default `node src/proxy.mjs` / `install.sh` / `start.ps1`)
  - `http://127.0.0.1:3462/v1` (`local_start.sh` / `local_start.fish`)
  - `http://<LAN-IP>:3463/v1` (`lan_start.sh` / `lan_start.fish`)
- **API Key**: `venice-web` (placeholder — any non-empty string works)

Verify the proxy is healthy and test a request:

```sh
# Health check
curl -s http://127.0.0.1:3456/health

# Full local diagnostics
node src/doctor.mjs

# List available models
curl -s http://127.0.0.1:3456/v1/models

# Test chat completion
curl -s http://127.0.0.1:3456/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer venice-web" \
  -d '{
    "model": "deepseek-v4-1-flash-uncensored",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'
```

### Connecting OpenCode to a remote / LAN proxy

Only the machine running `veniceweb2api` needs to be signed in. On another client machine, point OpenCode to your proxy URL (including `/v1` or any path prefix):

```sh
# Linux / macOS
node src/sync.mjs --base-url http://192.168.1.20:3463/v1
# or via installer without starting a local service
sh install.sh --no-service --base-url https://proxy.example.org/team/v1
```

On Windows:

```powershell
.\install.ps1 -BaseUrl https://proxy.example.org/team/v1
```

> **Only expose LAN mode (`0.0.0.0`) on a trusted network.** Anyone who can reach the port can send inference requests using your Venice account.

Sync preserves saved remote URLs (including path prefixes) across upgrades and updates both `opencode.json` and `opencode.jsonc` when present. Use `--base-url http://127.0.0.1:3456/v1` to switch back to loopback.

---

## How it works

| Step | Endpoint | Notes |
| --- | --- | --- |
| Session cookie | `venice.ai` cookie jar | long-lived Clerk `__client`, extracted or entered manually |
| Session JWT | `POST clerk.venice.ai/v1/client/sessions/<id>/tokens` | ~60 s lifetime, refreshed by the proxy, single-flight |
| Client attestation | `POST outerface.venice.ai/api/app/user/client_attestation/mint` | short-lived token, cached 5 minutes |
| Inference | `POST outerface.venice.ai/api/inference/chat/agents/ad-hoc` | newline-delimited SSE |
| Tool calls | emulated | the web endpoint does not accept OpenAI `tools` |

Exposed HTTP routes:

| Route | Purpose |
| --- | --- |
| `GET /health` | liveness, signed-in account, and active/allowed/rejected request counts |
| `GET /v1/models` | configured models and capabilities |
| `POST /v1/chat/completions` | streaming and non-streaming chat with tool emulation and vision |
| `POST /v1/images/generations` | image generation via free Venice web image models |
| `POST /v1/images/edits` | image editing via multipart or base64 data URLs |
| `POST /reload` | drop cached token/attestation (after re-login) |

Full protocol details, exact request/response shapes, and the tool-emulation protocol are documented in [docs/PROTOCOL.md](docs/PROTOCOL.md).

---

## Models

Use `GET /v1/models` for the full configured list (static and offline). After upgrading, run `node src/sync.mjs` and restart OpenCode.

The chat catalogue follows [CanArslanDev c523720](https://github.com/CanArslanDev/opencode-venice-web/tree/c523720) with this fork's DeepSeek IDs. The proxy uses the agent route for Flash Uncensored (`deepseek-v4-1-flash-uncensored`) and GLM 5.3 Flash. Other chat models use the classic route, including NVIDIA Nemotron 3.5 Lightning 30B and DeepSeek V4.1 Flash (1214) (`deepseek-v4-1-flash-1214`). A reported model mismatch ends the request. The last retry of a native tool loop can fall back to classic for Flash Uncensored if the text fits its measured window and there are no images.

Flash 1214 uses `deepseek-v4-1-flash-1214` (1,000,000 context and 131,072 output tokens in the signed-in web catalogue on 2026-12-17; the web route may enforce lower effective limits). Requests for the retired `1017` ID return a migration hint.

Flash 1214 and Flash Uncensored use the inference response directly. Provider access or quota errors still propagate. Other chat models, including a separately configured judge, retain the preflight for an active free catalogue entry (`model_not_free` on local denial).

Reports and benchmarks:
- [DeepSeek 4.1 stability report](docs/STABILITY-2026-12-17.md)
- [Independent coding comparison (96 live runs)](docs/DEEPSEEK-AB-2026-12-17.md)
- [0.1.5 release speed & reliability checks](docs/SPEED-2026-12-18.md)
- [Historical comparison from 0.1.0](docs/GELISIM-2026-12-18.md) (`node scripts/bench-history.mjs`)
- [Project goals & roadmap](docs/HEDEFLER.md)

Connection setup gets at most two retries for DNS and connect errors; rate limits end retries. Before SSE starts the proxy can return HTTP 429 or 504; after the first delta or heartbeat it emits an SSE error event and closes without `[DONE]`. Chat JSON bodies are capped at 64 MiB.

---

## Image generation and editing

The proxy answers OpenAI's image routes using free Venice web image models:

```sh
# Generate (default model: z-image-turbo; size and n are optional)
curl -s 127.0.0.1:3456/v1/images/generations -H 'content-type: application/json' \
  -d '{"prompt":"a red bicycle against a blue wall","size":"1024x1024"}' \
  | python3 -c 'import sys,json,base64; open("out.png","wb").write(base64.b64decode(json.load(sys.stdin)["data"][0]["b64_json"]))'

# Edit (multipart, like the OpenAI SDK sends it)
curl -s 127.0.0.1:3456/v1/images/edits -F image=@photo.png -F 'prompt=make the sky stormy'
```

| Endpoint | Models |
| --- | --- |
| Generate | `z-image-turbo` (default), `krea-2-turbo`, `chroma`, `wai-illu` (anime) |
| Edit | `firered-image-edit` (default), `qwen-edit-uncensored` |

- Sizes from 256 to 2048 per side are accepted and rounded to each model's supported resolution while preserving aspect ratio.
- `n` up to 4 runs generations in parallel (`chroma` varies per call; `z-image-turbo` and `wai-illu` are deterministic for identical prompts).
- Edits accept PNG, JPEG, WebP, or GIF as a multipart file or base64 data URL (remote URLs are not downloaded; `mask` is unsupported).
- `response_format: "url"` returns a `data:` URL because the proxy stores nothing.
- OpenAI model names (`dall-e-3`, `gpt-image-1`) map to the default model.

---

## Commands

| Command | What it does |
| --- | --- |
| `node src/proxy.mjs` | run the proxy in the foreground (default `127.0.0.1:3456`) |
| `bash local_start.sh` / `fish local_start.fish` | start on `127.0.0.1:3462` (Linux & Termux) |
| `bash lan_start.sh` / `fish lan_start.fish` | start on `0.0.0.0:3463` (Linux & Termux, trusted LAN only) |
| `node src/login.mjs` | interactive sign-in menu; stores session and syncs OpenCode |
| `node src/login.mjs --token` | hidden `__client` cookie prompt (Termux / Windows / headless) |
| `node src/login.mjs --menu` | explicitly show the sign-in menu |
| `node src/login.mjs --guided` | open a sign-in browser directly (macOS / Linux) |
| `node src/login.mjs --browser brave` | pick a browser explicitly for guided sign-in |
| `node src/login.mjs --browser brave --profile Default` | read an existing browser profile without opening a window |
| `node src/login.mjs --cookie "__client=…" --ua "Mozilla/5.0 …"` | non-interactive manual login |
| `node src/sync.mjs` | add/update the OpenCode provider |
| `node src/sync.mjs --default` | also set `model` and `agents.title.model` |
| `node src/sync.mjs --base-url URL` | configure OpenCode for a custom/remote proxy endpoint |
| `node src/sync.mjs --remove` | remove the provider from OpenCode config |
| `node src/doctor.mjs` | diagnose Node, session, proxy, and OpenCode config |
| `node src/doctor.mjs --probe-remote` | check a configured remote proxy's `/v1/models` without credentials |
| `node scripts/report-requests.mjs` | summarize latency, tool failures, compactions, and retries from diagnostics |
| `npm test` | run full offline test suite (parser, streaming, installers, startup) |
| `node test/smoke.mjs` | end-to-end smoke test against a running proxy |

---

## Configuration

All environment variables are optional:

| Variable | Default | Purpose |
| --- | --- | --- |
| `VENICE_WEB_CONFIG_DIR` | `~/.config/opencode/venice-web` | session file and logs |
| `VENICE_WEB_SESSION` | `<config dir>/session.json` | session file path |
| `VENICE_WEB_INSTALL_DIR` | `~/.local/share/veniceweb2api` | code copy location for `install.sh` |
| `VENICE_WEB_PORT` | `3456` | proxy port (`3462` in `local_start`, `3463` in `lan_start`) |
| `VENICE_WEB_HOST` | `127.0.0.1` | proxy bind address |
| `VENICE_WEB_CHAT_ROUTE` | per model | force `classic` or `agent` route (disables smart routing and cross-route fallback) |
| `VENICE_WEB_SMART_ROUTE` | `1` | use classic for short Flash turns that fit the measured classic window; set `0` to keep historical per-model routing |
| `VENICE_WEB_TOOL_FORMAT` | `json` | tool envelope format (`json` or experimental `xml`); XML is classic-route-only and validates complete calls before dispatch |
| `VENICE_WEB_DEBUG` | off | write raw model replies to `<config dir>/debug.log` |
| `VENICE_WEB_DUMP` | off | dump the last translated upstream request |
| `VENICE_WEB_TRANSPORT` | `auto` | upstream transport: `auto` (curl when installed), `curl`, or `fetch` |
| `VENICE_WEB_CURL` | `curl` | curl binary path |
| `VENICE_WEB_CURL_TLS_ARGS` | auto | extra TLS flags for curl (`--tlsv1.3` for OpenSSL on Linux by default) |
| `VENICE_WEB_STREAM_IDLE_MS` | `120000` | max ms between upstream chat reads (`0` disables) |
| `VENICE_WEB_HEADERS_TIMEOUT_MS` | `60000` | max ms waiting for preparation and response headers (`0` disables) |
| `VENICE_WEB_MAX_CONCURRENT` | `8` | concurrent HTTP requests per server; excess returns `503` + `Retry-After: 1` (`0` disables) |
| `VENICE_WEB_DIAGNOSTICS` | `1` in `start.ps1`, off elsewhere | structured request timing/status log at `<config dir>/requests.jsonl` (no prompts/replies) |
| `VENICE_WEB_TIMEOUT` | `900000` | per-request upstream timeout (ms) |
| `VENICE_WEB_LOG_FILE` | LAN launcher: `~/Desktop/agora-test.log` or `~/agora-test.log` | append console logs to a file (empty string disables) |
| `VENICE_WEB_TOOL_CHARS` | `8192` | soft character budget for [DeepSeek `run_code` history](docs/AGORA.md) (`0` for full history) |
| `VENICE_WEB_JUDGE` | on | set `0` to disable the judge checking whether a tool turn may end |
| `VENICE_WEB_JUDGE_MODEL` | same model for DeepSeek V4.1 Flash, `qwen3-5-35b-a3b` otherwise | override judge model (empty string always uses the request model) |
| `VENICE_WEB_JUDGE_TIMEOUT` | `45000` | judge timeout in ms |
| `VENICE_WEB_MIDDLEFACE` | `0.1.1128` | `x-venice-middleface-version` header |
| `VENICE_WEB_CLERK_VERSION` | pinned | Clerk frontend API version query |
| `OPENCODE_CONFIG` | `~/.config/opencode/opencode.json` | config file patched by `src/sync.mjs` |

---

## Security and privacy

- The session file (`~/.config/opencode/venice-web/session.json`, mode `600`) holds your Clerk cookie — treat it like a secret token and keep it out of git.
- Only `clerk.venice.ai` and `outerface.venice.ai` are contacted. Headers passed to `curl` go through a private `0600` temporary file deleted immediately after curl reads it, keeping tokens out of process lists.
- The proxy binds to loopback (`127.0.0.1`) by default. Do not expose it to untrusted networks.
- No password is stored. Logging out of venice.ai in the browser invalidates the cookie; re-run `node src/login.mjs` afterward.

---

## Limitations

- **Unofficial API**: Venice.ai web endpoints are undocumented and may change.
- **Emulated tool calls**: tool replies are buffered from a JSON envelope and converted to OpenAI `tool_calls` (reasoning can still stream live). See [docs/PROTOCOL.md](docs/PROTOCOL.md).
- **Route-dependent sampling**: `classic` forwards `temperature`, `top_p`, and output token limits; `agent` ignores them.
- **Streaming errors**: a stream can emit an error event after HTTP 200; clients should verify a final `[DONE]` marker.
- **Images**: only images in the latest user message (up to 10 data URLs) are sent as images; earlier images remain `[image]` placeholders. Remote image URLs are not fetched.
- **Official API features**: embeddings, video, and `/responses` require the official `api.venice.ai` API and can coexist alongside this proxy in OpenCode.

### NUL bytes and `400 Invalid request parameters`

Binary tool output containing NUL bytes can cause upstream `String must not contain null bytes` errors inside `systemPrompt`. `veniceweb2api` repairs raw control bytes in incoming requests and scrubs NUL bytes in outgoing strings automatically.

Passing `--with-nul-plugin` to `install.sh` installs `packaging/opencode-nul-sanitizer.ts` into `~/.config/opencode/plugins/` to provide the same protection for **other** providers in OpenCode.

---

## Troubleshooting

Run `node src/doctor.mjs` first, and check [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) for sign-in, port, model, and tool-call issues.

```sh
node src/login.mjs                                 # re-authenticate
node src/sync.mjs                                  # re-sync OpenCode models
node scripts/report-requests.mjs 1000              # inspect recent request diagnostics
tail -f ~/.config/opencode/venice-web/proxy.log    # view live proxy logs
launchctl kickstart -k gui/$(id -u)/ai.opencode.venice-web  # macOS service restart
systemctl --user restart ai.opencode.venice-web             # Linux service restart
```

---

## Claude Code skill: orchestrate OpenCode workers

`skills/opencode-orchestrator/` is a [Claude Code](https://claude.com/claude-code) skill that lets Claude plan tasks, dispatch `opencode run` workers (for example against free `venice-web/*` models via this proxy), and verify outputs independently before reporting completion.

Install once for your user, then restart Claude Code:

```sh
mkdir -p ~/.claude/skills
ln -s "$(pwd)/skills/opencode-orchestrator" ~/.claude/skills/opencode-orchestrator
# or copy it: cp -R skills/opencode-orchestrator ~/.claude/skills/
```

The skill exposes `preflight.sh`, `oc-run.sh`, `code.sh`, `ask.sh`, and `gate.sh`, with optional per-repo `.orchestrator/gate.local.sh` and `.orchestrator/STATUS.md`. Environment variables: `ORCH_MODEL` (required), `ORCH_ROOT`, `ORCH_LIMIT` (`1500`), `ORCH_RUNS`, `ORCH_AUTO` (`0`). Requires `opencode`, `perl`, `node`, and `git` on `PATH`.

---

## Related work

- [`despin/venice-ai-chat-proxy`](https://github.com/despin/venice-ai-chat-proxy) — password login, requires `wreq-js` for Chrome TLS fingerprints.
- [`weizsw/magpie-venice-web`](https://github.com/weizsw/magpie-venice-web) — Magpie plugin approach.
- [`Parsa-Nasiri/venice-free-ai-chat`](https://github.com/Parsa-Nasiri/venice-free-ai-chat) — anonymous access with per-IP daily caps.

---

## License

[MIT](LICENSE). Not affiliated with Venice.ai.
