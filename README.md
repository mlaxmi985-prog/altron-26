# ALTRON 26 (`mlaxmi985-prog/altron-26`)

Clean standalone Android WebView build with zero external build dependencies, offline NO-KEY fallback, and pure Altron identity.

## Structure
- `app/src/main/assets/index.html`: Single-file dark HUD UI (`CORE`, `VOICE`, `HUD`, `CONTROL`, `VAULT`, `AGENTS`, `CYBER`, `SETTINGS` across `A/B/C` modules) with IndexedDB offline persistence, Automation Engine, and Defensive Cyber Tools.
- `app/src/main/assets/agents.json`: `37` distinct agents across `7` squads + `OMEGA`.
- `app/src/main/assets/personas.json`: `Beast`, `Friend`, `Maya`, and `Friday` personas.
- `app/src/main/assets/automation_rules.json`: Default automation rules state.
- `app/src/main/java/com/altron/app/MainActivity.kt`: Android WebView shell (`applicationId com.altron25.app`) loading `file:///android_asset/index.html`.
- `runner/executor_api.py` & `requirements.txt`: Optional FastAPI runner (`ALTRON_OWNER_TOKEN`, HMAC-SHA256 verification, `EMERGENCY_LOCKDOWN`, `/automation/run`, `/mcp/call`).
- `skills/`: Blueprint skill definitions (`emergency_lockdown.md`, `mcp_bridge.md`, `hindi_3d_shorts.md`, `elevenlabs_tts.md`, `defensive_sec_lab.md`).
- `.github/workflows/build-apk.yml`: Checkout -> Java 17 -> `./gradlew assembleDebug --stacktrace` -> upload `app-debug.apk`.

## Local Build
```bash
./gradlew assembleDebug --stacktrace
```
APK output: `app/build/outputs/apk/debug/app-debug.apk`.
