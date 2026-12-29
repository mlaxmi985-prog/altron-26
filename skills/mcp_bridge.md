# MCP Connector Orchestration Skill

## Purpose
Connect external tools (`apper`, `scite`, `github_ops`, custom HTTPS Streamable HTTP endpoints) without bloating the lightweight Android APK.

## Guardrails
- Write-scoped connectors (`scope: "write"`) require explicit approval (`approval_id`) signed via HMAC-SHA256 before execution.
- Read-scoped connectors may run once HMAC-signed by the owner.
- Only `https://` endpoints configured via `ALTRON_MCP_ENDPOINTS` or `MCP_*_URL` env vars are permitted; redirects are disabled (`follow_redirects=False`).
- Every call uses a strict 15s timeout and returns a clean `fallback` payload if the remote MCP endpoint is offline or unconfigured.
