<p align="center">
  <img src=".github/logo.svg" width="80" alt="Wicek" draggable="false">
</p>

# Wicek

[![CI](https://github.com/xxczaki/wicek/actions/workflows/ci.yml/badge.svg)](https://github.com/xxczaki/wicek/actions/workflows/ci.yml)

> Opinionated, task-focused personal agent

Wicek takes care of tasks across the services and systems you rely on, right from Discord. It has no persona and no small talk: you ask, it works, and it reports back briefly. Under the hood it's small on purpose: a lean TypeScript app that deploys to Kubernetes with a single Helm chart.

> [!WARNING]
> This project is experimental and should not be used directly as-is.

## History

Wicek started as a replacement for OpenClaw, its initial inspiration, which was too bloated, too pricey, and too risky for one person on a Raspberry Pi. It was built from scratch around Claude Code, which already provides the agent loop, memory, skills, and subagents. Wicek adds the Discord interface, configuration that lives entirely in git instead of being changed by the agent, and a security model built on isolation.

When hosted personal agents like Meta's Muse, OpenAI's Dots, and Grok Bot arrived in late 2026, they raised the bar for what a personal agent is expected to do, from browsing on its own to acting inside your accounts, and much of Wicek's later roadmap, website logins included, grew out of them. Wicek takes the same direction on your own hardware, with fewer integrations and stricter boundaries.

## Philosophy

- **Minimal surface.** As little code and instruction as possible. Point the agent in the right direction and trust it to work out the rest, instead of wrapping every API in an abstraction.
- **Creative constraints over more code.** When something gets risky or complex, constrain it (isolate it, narrow its tools, cut its network) rather than adding layers on top.
- **Architecture over instructions.** Prompts and filters are a first layer, and adaptive attacks get past them ([The Attacker Moves Second](https://arxiv.org/abs/2510.09023)). The guarantees come from what an agent can't do: hold credentials, reach the network, or call tools it wasn't given.
- **No agent gets all three.** Following Meta's [Agents Rule of Two](https://simonw.substack.com/p/new-prompt-injection-papers-agents), an agent that reads untrusted data next to sensitive data gets no way to act or reach out. Readers, described below, are how Wicek does this.
- **The agent never holds a secret.** A broker sidecar adds credentials on the way out. Tokens, SSH keys, and website passwords never enter the agent's container or context.
- **Security is worth paying for.** It serves one person, not thousands, so extra pods and VMs for isolation are a fine trade. The boundaries are maintained infrastructure (Kata, Cilium, Kubernetes policies) that rarely changes, which is where review effort is best spent.
- **Local means control.** It runs on your hardware so it can be trusted with your own systems: SSH, Home Assistant, the network.
- **GitOps, not self-configuration.** Prompts, agents, skills, cron jobs, and the deployment live in git. Wicek proposes changes to itself as pull requests instead of editing its own config.

Some data, like bank transactions, is both sensitive and partly written by third parties. Wicek doesn't read it itself. It asks a **reader**: a separate agent with a single job, running in its own Kata VM, whose network access is limited down to the DNS names of the one API it needs. The reader's answer goes straight to you in Discord and never back to the main agent, so text a third party wrote can't steer an agent that's able to act. It's a static take on the [dual LLM pattern](https://simonwillison.net/2023/Apr/25/dual-llm-pattern/) and [CaMeL](https://arxiv.org/abs/2503.18813): written once per integration instead of planned per request.

## Capabilities

- **Chat** – DMs, mentions, and threads, with live progress, steering mid-task, and files in both directions
- **Homelab** – K3s, ArgoCD, Grafana Cloud, and SSH, plus triage of Grafana alerts and GitHub CI failures
- **Home and network** – Home Assistant and UniFi
- **Mail, calendar, and bank** – read-only iCloud mail, the iCloud calendar, and bank transactions
- **Website logins** – logins from a 1Password vault, emailed codes included, without the model seeing a password
- **Apple Health** – a small iPhone app (`ios/`) uploads a HealthKit snapshot, signed with a Secure Enclave key, to its own reader
- **Commute alerts** – checks the routes in `commute.json` against live BVG/VBB data and DMs alternatives only when a disruption hits them
- **Schedules** – cron prompts in git, such as the weekly ETF recap and maintenance sweeps. Background jobs stop after 3 hours or on `/stop`, while conversations have no time limit
- **Memory** – Claude Code's auto-memory on persistent storage

## Deployment

Runs on a single-node K3s cluster (Raspberry Pi 5). See [xxczaki/homelab](https://github.com/xxczaki/homelab) for the full cluster setup The Helm chart lives in [`deploy/chart`](deploy/chart), and every merge to `main` deploys it by pinning the commit in homelab.

### Credential broker

Service credentials live in a sidecar (`ghcr.io/xxczaki/wicek-broker`, source in `broker/`), not in the agent container. It is [mitmproxy](https://mitmproxy.org/) with a small add-on, listening on `127.0.0.1:3128`. The agent container sends its traffic through it via `HTTP(S)_PROXY` and trusts the broker's CA, so tools call the real URLs without credentials and the broker adds the real ones. The image sets a placeholder `GH_TOKEN` because `gh` refuses to run without one. Git needs no credential helper.

Only hosts listed in the config are intercepted. Everything else is tunneled through untouched, and the hosts in `NO_PROXY` (Discord, claude.ai) bypass it. The chart adds the Claude API itself, so the agent holds only a placeholder Claude token. For a listed host, the broker drops client `Authorization`/`Cookie`/CSRF headers, adds its own, removes `Set-Cookie` and CSRF headers from the response, and logs one line per request without bodies or query strings. It always sends the real host as `Host` and TLS server name, whatever the client asked for. Bodies are streamed, so large files don't fill its memory, except requests for `claude`, `imap`, `logins`, and `unifi`, where the broker needs the body. Auth types:

- `bearer` – `Authorization: Bearer <tokenFile>`
- `claude` – `bearer` for the Claude API that forwards only plain `POST /v1/messages` calls. It refuses MCP servers, Anthropic's own tools (web fetch, web search), and images or documents by URL, because Anthropic's servers would contact other hosts for them, out of reach of the network policy. Readers use it
- `basic` – `Authorization: Basic` from `username` or `usernameFile`, plus `passwordFile`
- `home-assistant` – `bearer`, plus the `access_token` in the WebSocket `auth` message
- `enable-banking` – `Authorization: Bearer` with a short-lived RS256 JWT signed with `privateKeyFile`, its `kid` read from `applicationIdFile`
- `google-service-account` – `Authorization: Bearer` with an access token for `scopes`, exchanged for an RS256 JWT signed with the service account JSON key in `keyFile` and cached until 5 minutes before it expires
- `github-app` – a GitHub App installation token, minted with an RS256 JWT signed with `privateKeyFile` (issuer from `clientIdFile`) for the installation in `installationIdFile`, cached until 5 minutes before it expires. `Authorization: Bearer` by default, or `Basic` with `x-access-token` when `scheme` is `basic` (for git over HTTPS). Optional `apiUrl`
- `unifi` – logs in with `usernameFile`/`passwordFile`, keeps the `TOKEN` cookie and CSRF token, logs in again after a 401
- `imap` – the broker answers the request itself as a read-only mail gateway for `server` (port 993), logging in with `usernameFile`/`passwordFile`. Endpoints: `GET /folders`, `/search` (`folder`, `from`, `to`, `subject`, `text`, `since`, `before`, `unseen`, `limit`) `/message` (`folder`, `uid`) and `/attachment` (`folder`, `uid`, `index`, raw bytes up to 25 MB). It opens folders with `EXAMINE` and fetches with `BODY.PEEK`, so it can't change the mailbox or mark messages as read. Use a made-up host such as `http://imap.broker`
- `logins` – the broker answers the request itself with the logins in a 1Password vault, read with the `op` CLI and the service account token in `tokenFile`. Endpoints: `GET /list` (item ids, titles, domains, and placeholders, never values) and `/code?item=<id>` (digit sequences from the newest email sent by the item's domain in the last 10 minutes, read over IMAP from `mailServer` with `mailUsernameFile`/`mailPasswordFile`). Use a made-up host such as `http://logins.broker`

Optional per host: `methods` (allowlist), `paths` (glob allowlist, matched without the query string; other paths get a 403) and `insecureTls` (self-signed upstreams). Top-level `"blockUnlisted": true` rejects every host not in the list instead of tunneling it. Hosts may use a leading `*.` wildcard. The config is read from `BROKER_CONFIG` (default `/etc/broker/config.json`):

```json
{
  "hosts": [
    {
      "host": "parsify.grafana.net",
      "auth": { "type": "bearer", "tokenFile": "/run/broker/grafana-cloud/credential" }
    }
  ]
}
```

Mail is quarantined from the main agent. The gateway's tools (`src/claude/mail.ts`) belong to a `mail-reader` subagent that can't use anything else, and hooks stop every other agent and tool from reaching them or the gateway. Email can carry prompt injection, so its text only reaches an agent that can't act on it, and the main agent gets summaries.

The CA is generated once per pod in a sidecar-only volume. Only the certificate (`/run/broker-ca/ca.pem`) and a system bundle that includes it (`bundle.pem`) are shared with the agent. The sidecar also runs `ssh-agent` on `SSH_AUTH_SOCK` with the keys in `SSH_KEY_FILES` (space-separated), so the agent can use SSH keys without reading them.

Website logins: the user moves a Login item into the vault. Each broker process caches login inventory metadata for 10 minutes and the last form-fill item separately for 30 seconds. Authenticator codes and file reads bypass the cache. The main agent and `account-browser` can check the shared daily and per-token hourly limits with `get_login_quota`. They can search `list_logins` by title or domain (25 results per page by default, up to 100). Only `account-browser` can call `get_login` for one item ID. It types placeholders such as `WICEK_LOGIN_<item id>_PASSWORD` in the account browser, and gets emailed login codes from `/code`.

Both browsers start on demand. The first browser action starts Chromium, and after ten idle minutes it exits, which closes its tabs but keeps its profile until the container is replaced. Wicek wakes the work browser from a `PreToolUse` hook (`src/claude/work-browser.ts`), and the account browser's MCP server wakes its own. Login searches, tool discovery and health checks leave it asleep. One account-browser agent at a time can use the shared browser. Competing agents receive a busy response and can retry later. When the agent stops or the query ends, Wicek closes site tabs and leaves a blank tab. Cookies persist. Each Chromium has a 768 MiB memory limit, and `chromium/run.sh` kills it at 75% of that, because at the limit it can thrash for minutes before the kernel steps in. The next browser action starts it again with the same profile. The whole Wicek pod is limited to 1.5 GiB and the account browser pod to 1.25 GiB (`podResources`, `accountBrowser.podResources`). `accountBrowser.priorityClassName` can make the account browser the first pod evicted when the node runs low on memory.

There are two browsers. The `chromium` sidecar in the Wicek pod is the work browser: full `chrome-devtools` tools (JavaScript, console, network, uploads) for general browsing and engineering work, with no logins and no proxy. The account browser (`accountBrowser`) runs in its own pod (`deploy/chart/templates/account-browser.yaml`): Chromium on a virtual display (software WebGL through SwiftShader and the `accountBrowser.timezone` timezone, since a browser without WebGL or with a timezone that doesn't match the IP gets Cloudflare Turnstile checkboxes instead of passing silently), a broker that holds only the logins token and proxies the browser over HTTP/1.1 only (mitmproxy answers 502 when a server sends an HTTP/2 GOAWAY before its response, which broke Telekom's login), and an MCP server (`src/browser.ts`) that runs `chrome-devtools-mcp` against Chromium. Only the `account-browser` subagent gets it, as the agent-scoped MCP server `account-browser` (`ACCOUNT_BROWSER_MCP_URL`). Wicek reaches only that MCP server and the broker's login gateway, never Chromium's debugging port. The MCP server offers only navigation, input, snapshot, and screenshot tools: JavaScript evaluation, console, network, performance, memory, extension pages, `file:` URLs, and local file paths are off, so nothing can read a filled-in value back. Screenshots with a `filePath` are saved by a Wicek hook (`src/claude/screenshots.ts`) under `/data/outbox` or `/data/tmp`. Chromium saves downloads to a volume shared with the MCP server, which serves them read-only on `GET /downloads` and `GET /downloads/<name>`. The subagent's `list_downloads` and `save_download` tools (`src/claude/downloads.ts`) copy a file to `/data/outbox/browser/` so it can be sent to Discord.

A login works on the whole website of each saved URL, like 1Password's default, "Fill anywhere on this website": one saved for `app.example.com` also works on `example.com` and `auth.example.com`. The broker finds the website with the public suffix list, so `one.github.io` and `two.github.io` stay separate. It doesn't read 1Password's per-URL autofill setting, so "Only fill on this exact host" has no effect here.

Many sign-in and payment pages encrypt fields in the page before sending them (Amazon's sign-in, Adyen's card fields), so the real value has to be in the page, not swapped in on the way out. A small extension (`chromium/extension/`) watches for a complete placeholder in any input. Its service worker asks the broker's `POST http://logins.broker/fill` for the value, and the broker answers only requests with the extension's `Origin` and only for HTTPS pages on one of the item's websites, using the frame URL Chrome reports rather than anything the page says. The content script runs in the extension's isolated world and sets the value with an `input` event, so the page's own code picks it up. Fields with a `maxlength` shorter than the placeholder get the limit lifted while a placeholder is being typed, and it comes back once the field holds anything else. Authenticator codes don't use placeholders: code fields come in too many shapes (one box per digit, digit-only inputs), so the `get_login_otp` tool (gateway `/otp`) hands the agent the current code from the item's 1Password authenticator to type, the same way `get_login_code` hands out emailed codes. A code alone is short-lived and useless without the password, which the agent never sees. A second script (`passkeys.js`) runs in the page's own world and makes every passkey request fail at once. The account browser holds no passkeys, and a pending request opens Chrome's passkey dialog, which blocks all typing in the tab. Amazon's sign-in asks for a passkey on load, then falls back to the password field. As a fallback for pages that send the form before the fill lands, Chromium's traffic still goes through a second mitmdump process on `BROKER_BROWSER_PORT` (3129) that runs only `browser.py` and swaps placeholders in plain request bodies under the same domain rule. It never adds API credentials. Chrome trusts the broker's CA through `--ignore-certificate-errors-spki-list`, with the hash the broker writes to `/run/broker-ca/spki`. The subagent has only account browser and login tools and can't navigate off the login's websites, and hooks keep other agents from the account browser, the login tools, the gateway, and typing placeholders into the work browser. A page on a login's own domain can still read what it receives, as it would for any user.

Certificate logins such as ELSTER's Zertifikatsdatei read a key file in the page. A Login item with exactly one attached file and a URL with a path (e.g. `https://www.elster.de/eportal/login/softpse`) gets that file attached on pages under that path: the content script cancels every file chooser in the account browser, asks the broker's `POST http://logins.broker/file`, and sets the returned file on the input with a `change` event. The agent clicks the file field and types the password placeholder, so it never sees the file or the password. Domain matching alone never hands out a file, so upload forms elsewhere on the same site stay empty.

### Readers

A reader answers questions about one untrusted data source (e.g. bank transactions) from a separate pod: `node dist/reader.js` running an Agent SDK query with only Bash, in a Kata VM. Its credential broker runs as its own pod outside the VM with `"blockUnlisted": true`, so the reader can reach only that broker, and the broker only the hosts in its config – everything else gets a 403. The main agent calls a reader with the `ask_reader` tool (`src/claude/readers.ts`, configured by the `READERS` env var), and the bot posts the answer straight to Discord, so the main agent never sees text a third party could have written. The answer is an embed labeled as private, and a `PostToolUse` hook ends the main agent's turn right after it, so it can't add its own take.

Readers whose API needs a browser login get a redirect URL, `READER_CALLBACK_URL` (`<webhooks host>/hooks/callback/<reader>`). The reader saves a random `state` to `<state dir>/pending-callback` before handing out the login link. When the browser comes back, the webhook server shows a static page and forwards the query to the reader's `POST /callback`, which compares `state` in code (constant time, single use) before the model sees anything. The answer goes to the conversation that last asked that reader (in memory, else the owner's DMs). Without a matching state the public route does nothing.

A reader with `shareAnswers: true` returns its answers to the main agent instead, which can combine them with other data. That's only for data no third party can write to, such as Apple Health from your own phone: the agent can act on what it reads, and what it sees could leak.

After changing Kata, Cilium, or the broker, run `scripts/check-readers.sh` (it takes `kubectl` options such as `--context`) to check that every reader still answers and is still isolated.

The reader fetches the broker's CA from `http://mitm.it/cert/pem` through the broker before each question, since the broker generates a new one when it restarts. Its system prompt is the shared rules in `src/reader.ts`, the reader's own prompt mounted at `READER_PROMPT_PATH`, and `<state dir>/notes.md` – facts the user stated, never API data. It keeps state in `READER_STATE_DIR`.

Each `POST /ask` carries the main side's conversation key (`dm:`, `thread:`, or `channel:`), and the reader resumes one Agent SDK session per key (`src/reader/sessions.ts`), so follow-ups build on earlier answers. Transcripts contain API data, so they live under `HOME` (an emptyDir), not in the backed-up state directory. They're lost on restart and deleted after 12 idle hours or beyond 20 sessions.

## AI disclosure

This project contains code generated by Large Language Models (LLMs), under human supervision and proofreading.

## License

MIT
