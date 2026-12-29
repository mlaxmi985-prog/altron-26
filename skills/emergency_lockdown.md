# Emergency AI Lockdown & Kill-Switch Skill
- Trigger instant `LOCKDOWN` from `CONTROL` or `POST /lockdown` on `runner/executor_api.py`.
- Stops active Web Speech TTS streams and blocks command execution until Owner PIN (`CONTROL`) or `ALTRON_OWNER_TOKEN` + HMAC-SHA256 `POST /unlock`.
