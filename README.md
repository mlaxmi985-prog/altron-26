# ALTRON-26

Standalone multi-agent voice-first AI command center (Web + Android APK) strictly isolated from `Jarvis-09` and legacy `altron`.

## Architecture
- **37 Agents across 7 Squads**: `ALTRON-OMEGA` (37th meta-orchestrator) + 36 squad agents (`CORE`, `CODE`, `SEC`, `DATA`, `MEDIA`, `OPS`, `RECON`).
- **3 Core Modules (9 Views)**:
  - **Module A (`CORE`, `VOICE`, `HUD`)**: Animated Command Orb, live transcript, Dual Modes (**Friendly Beast Mode** + **Ethical Hacking AI**), non-blocking Send, ElevenLabs TTS + native fallback, IndexedDB offline cache.
  - **Module B (`CONTROL`, `VAULT`, `SETTINGS`)**: Encrypted AES-256-GCM Vault, Owner PIN, non-blocking Save/Test/Revoke provider key vault (`Gemini`, `OpenAI`, `Anthropic`, `DeepSeek`, `ElevenLabs`), `ALTRON_HMAC_SECRET` device signing, MCP connector testing.
  - **Module C (`GUARD`, `AGENTS`, `LOGS`)**: `EMERGENCY_LOCKDOWN` kill-switch, HMAC-SHA256 unlock & approval gates, 37-agent status view, CI/error log diagnostics.
- **Backend (`runner/executor_api.py`)**: FastAPI + APScheduler + `httpx` multi-model router, `ALTRON_OWNER_TOKEN` auth, HMAC-SHA256 verification (`ALTRON_HMAC_SECRET`), `EMERGENCY_LOCKDOWN` handler, MCP bridge, ElevenLabs `/tts`, and `scripts/test.sh`.
- **Skills Pack (`skills/`)**: `emergency_lockdown.md`, `mcp_bridge.md`, `hindi_3d_shorts.md`, `elevenlabs_tts.md`, `defensive_sec_lab.md`.
- **Android APK (`android/`)**: Lightweight WebView wrapper (`com.altron26.app`) loading bundled `altron.html` / `index.html` with native speech, TTS, file export, and background server check.

## Environment Variables (Backend / Render / Railway / Cloud Run)
Never hardcode keys in HTML/JS or GitHub. Set them on the cloud runner:
- `ALTRON_OWNER_TOKEN` (required): single-owner bearer header (`X-Altron-Token`).
- `ALTRON_HMAC_SECRET` (required for `/execute`, `/mcp/call`, `/unlock`): HMAC-SHA256 signing secret.
- `GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY` (at least one for cloud AI).
- `ELEVENLABS_API_KEY` (optional): server-side Hindi/Hinglish voice synthesis.
- `DATABASE_URL` (optional): PostgreSQL / Supabase connection string after running `schema.sql`.

## Local Development & APK Build
```bash
npm ci && npm run build
python3 -m pytest -q tests
uvicorn runner.executor_api:app --host 0.0.0.0 --port 8000
gradle -p android assembleDebug --no-daemon
```

APK output: `android/app/build/outputs/apk/debug/app-debug.apk`.
