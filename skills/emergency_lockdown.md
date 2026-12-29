# Emergency AI Lockdown & Kill-Switch Skill

## Purpose
Provide an instant, fail-closed `EMERGENCY_LOCKDOWN` circuit breaker across the HUD (`GUARD` tab) and `runner/executor_api.py`.

## Behavior
1. Triggering `POST /emergency-lockdown` (requires `X-Altron-Token`):
   - Cancels active async tasks and sets `tts_aborted_at`.
   - Sets `STATE["locked"] = True` and `STATE["emergency_lockdown"] = True`.
   - Clears pending approval tokens so stale approvals cannot be replayed.
   - Blocks `/run`, `/execute`, `/mcp/call`, `/tts`, `/sync`, and `/automation/*`.
2. Client HUD immediately cancels Web Speech / Android TTS, stops queued outbox flushes, and switches the Command Orb and status badge to `LOCKDOWN`.
3. Unlocking requires **both** `ALTRON_OWNER_TOKEN` and a fresh HMAC-SHA256 signature (`X-Altron-Timestamp` + `X-Altron-Signature` signed with `ALTRON_HMAC_SECRET`) via `POST /unlock` or `POST /lockdown`.
