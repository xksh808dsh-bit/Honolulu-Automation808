# 808 Agents — SuperAGI · Genspark CoGPT · Hermes808 · Viktor808 · OpenClaw808

Five local-first AI agents that live between your apps and your terminal, built on
one shared core and shipped as a **zero-install, offline-first, tap-and-app** package.

- **No `npm install`.** Pure Node.js 18+ standard library — runs anywhere Node runs.
- **No API key required.** A local rule-based fallback is included; plug in any
  OpenAI-compatible LLM (OpenAI, Puter, Ollama, OpenRouter, Together, Groq, …) via
  `SUPERAGI_LLM_KEY` + `config.json` whenever you want full intelligence.
- **Your files never leave the machine** unless you call a network tool or point
  the agent at a remote LLM. Everything is audited to `superagi/logs/audit.jsonl`.

| Agent | Role | Super power |
|---|---|---|
| **SuperAGI** | Personal terminal assistant — the bridge between apps ↔ terminal | **Bridge** — register apps, emit events, inspect the daemon |
| **Genspark CoGPT** | File & integrated-automation engineer / architect / full DevSecOps | **Forge** — plan → scaffold → lint → test → audit |
| **Hermes808** | Messenger & integration super-agent | **Relay** — notify, webhook, RSS, broadcast, schedule |
| **Viktor808** | Deploy / release / red-team vanguard | **Vanguard** — deploy, release, rollback, port-scan, load-test, headers |
| **OpenClaw808** | Open-source research claw | **Harvest** — fetch, crawl same-origin, web search, compile briefs |

Each agent shares a core tool set (fs read/write/edit/search, shell, git, memory,
network fetch, app open, automation workflows) and adds its own skill pack on top.

---

## Tap-and-app (easiest)

Requires [Node.js 18+](https://nodejs.org).

```bash
node tap.js
```

That single command:

1. Starts the **SuperAGI daemon** on `http://127.0.0.1:7777`.
2. Starts the **agent cockpit** on `http://127.0.0.1:7778` and opens it in your browser.
3. The cockpit proxies `/api/*` to the daemon, so no CORS, no setup.

Double-click alternatives (no terminal needed):

- **macOS** — double-click `tap.command`
- **Windows** — double-click `tap.bat`
- **Linux** — run `./tap.sh`

In the cockpit, pick an agent on the left and start typing. Try:

- `list files`
- `git status`
- `lint the workspace` (CoGPT)
- `port scan 7770 to 7800` (Viktor)
- `list bridge endpoints` (SuperAGI)
- `run the health-check workflow`

---

## Terminal usage

```bash
# interactive chat (SuperAGI)
node superagi/bin/superagi.js

# one-shot
node superagi/bin/superagi.js run "read README.md"

# pick an agent: superagi | cogpt | hermes | viktor | openclaw
node superagi/bin/superagi.js viktor run "scan ports 1 to 1024"
node superagi/bin/superagi.js cogpt run "lint the workspace"
node superagi/bin/superagi.js hermes run "list workflows"

# start just the HTTP daemon (apps and the browser console both speak to it)
node superagi/bin/superagi.js serve --port 7777
```

In a chat session:

- `/reset` — start a new conversation
- `/approve all` — auto-approve tool calls (useful when you trust the plan)
- `/approve ask` — prompt before every dangerous tool (default in TTY)
- `exit` / Ctrl+D — leave

---

## HTTP API (apps ↔ terminal bridge)

The daemon exposes a small JSON API. Used by the cockpit and by anything else
you want to wire in:

| Method | Path | Purpose |
|---|---|---|
| GET | `/healthz` | service status |
| POST | `/v1/chat` | `{ message, persona, stream? }` — run the agent loop |
| GET | `/v1/workflows` | list automation workflows |
| POST | `/v1/workflows/:name/run` | execute a workflow |
| GET | `/v1/session` | current session info |
| POST | `/v1/reset` | reset conversation |
| GET | `/v1/approvals` | pending approval (when `SUPERAGI_APPROVE=1`) |
| POST | `/v1/approvals` | approve/deny a pending tool call |

Set `SUPERAGI_TOKEN` to require `Authorization: Bearer <token>`.

### Curl example

```bash
curl -s -X POST http://127.0.0.1:7777/v1/chat \
  -H 'content-type: application/json' \
  -d '{"message":"list files","persona":"superagi"}'
```

Streaming (SSE) is supported — pass `"stream": true`.

---

## Adding a real LLM

Edit `superagi/config.json`:

```json
{
  "llm": {
    "provider": "openai-compatible",
    "baseUrl": "https://api.openai.com/v1",
    "model": "gpt-4o-mini",
    "apiKeyEnv": "SUPERAGI_LLM_KEY",
    "stream": true
  }
}
```

Then set the key:

```bash
export SUPERAGI_LLM_KEY=sk-...
```

Any OpenAI-compatible endpoint works — Ollama (`http://127.0.0.1:11434/v1`),
OpenRouter, Together, Groq, Puter's proxy, etc.

---

## Project layout

```
.
├── tap.js                    # zero-friction launcher (daemon + console)
├── tap.command / tap.bat / tap.sh
├── console/                  # in-browser agent cockpit (static, offline)
│   ├── index.html
│   ├── styles.css
│   └── app.js
└── superagi/
    ├── bin/superagi.js       # CLI entry
    ├── config.json           # runtime, LLM, security config
    ├── workflows/            # declarative automation flows (JSON)
    ├── plans/   briefs/      # written by Forge and Harvest
    ├── logs/audit.jsonl      # append-only security + tool audit
    ├── memory/history.jsonl  # cross-session facts
    ├── state/bridge.json     # registered app endpoints / events
    └── src/
        ├── agent.js          # shared agentic loop
        ├── cli.js            # REPL + one-shot + daemon launcher
        ├── server.js         # HTTP bridge
        ├── llm.js            # OpenAI-compatible client + offline fallback
        ├── tools.js          # core tool set (fs, shell, git, memory, ...)
        ├── personas.js       # system prompts for all five agents
        ├── workflows.js      # declarative automation engine
        ├── util.js
        └── skills/
            ├── index.js
            ├── bridge.js     # SuperAGI
            ├── forge.js      # Genspark CoGPT
            ├── relay.js      # Hermes808
            ├── vanguard.js   # Viktor808
            └── harvest.js    # OpenClaw808
```

The original Puter.js multi-LLM chatbot files (`index.html`, `styles.css`,
`js/puter*.js`, `manifest.json`, `server.js`) are preserved at the repo root.

---

## Security model

- All operations are confined to the workspace root by default (no `..` escapes).
- Blocked paths: `.ssh/`, `.gnupg/`, `/etc/shadow`, `*.env`.
- Shell runs through an allowlist (`config.security.allowedShellCommands`) — add
  binaries you want the agent to use.
- Dangerous tools (`fs.write`, `fs.edit`, `fs.remove`, `shell.exec`,
  `network.fetch`, `app.open`, and each skill's destructive tool) require
  approval in the TTY, or run headless with `SUPERAGI_APPROVE=0` and the
  auto-approve flag.
- Viktor's port-scan / load-test tools refuse non-localhost hosts unless added
  to `security.scanAllowlist`.
- Secrets in tool results are redacted before they reach the audit log or LLM.
- Every tool call and result is appended to `superagi/logs/audit.jsonl`.

---

## Workflows & automation

Workflows are JSON files in `superagi/workflows/`. Each step is a tool call;
later steps can reference earlier outputs with `${steps.<id>.result.<field>}`.

The included `health-check` reports pwd/git/files/disk. Add your own — they show
up in the cockpit and via `workflow.list` / `workflow.run`.

---

## License

MIT.
