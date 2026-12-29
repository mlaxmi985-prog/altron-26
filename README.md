# ALTRON

Android command center with a cloud AI backend and an offline fallback.
37 agents: **ALTRON-OMEGA** (supervisor) and 36 squad agents. An agent is a role
chosen by keyword routing and given to the selected AI model, not a separate program.

## Layout
| Path | What it is |
|---|---|
| `web/` | TypeScript and CSS source; `npm run build` writes `altron.html` |
| `android/` | Kotlin and Java app: WebView, speech, background check |
| `main.py`, `db.py`, `agents.json` | FastAPI backend, scheduler, database, routing table |
| `core-worker/` | Optional Rust token check and encryption service |
| `schema.sql` | PostgreSQL / Supabase tables |
| `scripts/` | `test.sh`, `deploy.sh`, `healthcheck.sh` |

Edit files in `web/`, not `altron.html`.

## APK
Push to `main`, open **Actions**, open the latest run, download **altron-apk**.
Each run signs with a new key, so updating means uninstalling first (export or
sync the Vault before that). To keep one key, add your keystore (alias
`androiddebugkey`, passwords `android`) as the secret `DEBUG_KEYSTORE_BASE64`.

## Backend (Render or Railway)
- Build: `pip install -r requirements.txt`
- Start: `uvicorn main:app --host 0.0.0.0 --port $PORT`

| Variable | Required | Meaning |
|---|---|---|
| `ALTRON_OWNER_TOKEN` | yes | A long random password you choose |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY` | at least one for cloud AI | Server-side provider keys |
| `ANTHROPIC_MODEL`, `OPENAI_MODEL`, `GEMINI_MODEL`, `DEEPSEEK_MODEL` | no | Override the model ID |
| `DATABASE_URL` | no | Supabase connection string (session pooler) |
| `GITHUB_REPO` | no | `user/altron`, for the hourly repo check |
| `CORE_WORKER_URL` | no | e.g. `http://127.0.0.1:8787` |

Then in the app: SETTINGS, enter the https URL and token, **Test API**.

## AI providers
Add keys in the app's SETTINGS. No backend is needed for this.

| Task (Auto-Route) | Order tried |
|---|---|
| Coding, debugging, architecture, security labs | Claude Fable 5.2, GPT-6.3 Astra, DeepSeek V4.1 Flash, Gemini 4 Neon |
| Chat, scripts, prompts | Gemini 4 Neon, DeepSeek V4.1 Flash, GPT-6.3 Astra, Claude Fable 5.2 |

Providers without a key are skipped. Edit `providers.json` to change the order.
Phone keys are encrypted in the app's IndexedDB and left out of exports and
sync. That protects stored data, not a compromised phone, so set spending limits
with each provider. Gemini 4 Neon needs a paid Gemini API project.
Requests are text only; image and file input are not supported yet.

## Database
Run `schema.sql` in the Supabase SQL editor **before** setting `DATABASE_URL`
(otherwise the server starts locked). VAULT then has **Sync with cloud
database**. Sync is manual; the newest edit of a note wins. Notes saved without
a passphrase are stored in the database as readable text.

## Rust worker
`cd core-worker && ALTRON_OWNER_TOKEN=... cargo run --release`
It must run on the same machine as the backend. The backend works without it.

## Limits
- No AI offline: notes, time, status and lockdown work; other requests are queued.
- Without `DATABASE_URL`, server logs and lockdown reset on restart.
- Free hosts sleep when idle, pausing scheduled jobs.
- Android runs the background check roughly every 15 minutes and may delay it.
- The PIN stops casual use; it does not protect a fully compromised phone.
- Reset in SETTINGS erases the phone's data, not the cloud database.
