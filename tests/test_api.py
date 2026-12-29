import json
import os
import time

os.environ["ALTRON_OWNER_TOKEN"] = "test-token"
os.environ["ALTRON_HMAC_SECRET"] = "test-hmac-secret-32-chars-minimum"
for name in ("OPENAI", "ANTHROPIC", "GEMINI", "DEEPSEEK", "ELEVENLABS"):
    os.environ.pop(name + "_API_KEY", None)
os.environ.pop("CORE_WORKER_URL", None)

from fastapi.testclient import TestClient  # noqa: E402

import main  # noqa: E402
from runner import executor_api  # noqa: E402

client = TestClient(executor_api.app)
AUTH = {"X-Altron-Token": "test-token"}


def _signed_headers(method: str, path: str, body_obj=None) -> dict[str, str]:
    ts = str(int(time.time()))
    raw = b"" if body_obj is None else json.dumps(body_obj).encode("utf-8")
    sig = executor_api.compute_hmac_signature(os.environ["ALTRON_HMAC_SECRET"], ts, method, path, raw)
    return {**AUTH, "X-Altron-Timestamp": ts, "X-Altron-Signature": sig}, raw


def test_37_agents():
    assert len(main.SQUADS) == 7
    assert sum(map(len, main.SQUADS.values())) + 1 == 37
    res = client.get("/agents")
    assert res.status_code == 200 and res.json()["total_agents"] == 37


def test_routing():
    assert main.route("debug my webview")[0] == "CODE"
    assert main.route("hello there") == ("OMEGA", "ALTRON-OMEGA")
    assert main.route("hello", "SEC")[0] == "SEC"


def test_token_required():
    assert client.post("/run", json={"command": "hi"}).status_code == 401
    assert client.post("/run", json={"command": "hi"}, headers=AUTH).status_code == 200


def test_firewall_and_emergency_lockdown():
    assert client.post("/run", json={"command": "rm -rf /"}, headers=AUTH).json()["blocked"]

    lock_res = client.post("/emergency-lockdown", headers=AUTH)
    assert lock_res.status_code == 200 and lock_res.json()["emergency_lockdown"] is True
    assert client.post("/run", json={"command": "hi"}, headers=AUTH).json()["blocked"] is True
    assert client.post("/tts", json={"text": "hello"}, headers=AUTH).status_code == 423

    # Unlock without HMAC must be rejected
    assert client.post("/unlock", headers=AUTH).status_code == 403
    assert client.post("/lockdown", json={"locked": False}, headers=AUTH).status_code == 403

    # Unlock with valid HMAC succeeds
    headers, raw = _signed_headers("POST", "/unlock")
    unlock_res = client.post("/unlock", content=raw, headers=headers)
    assert unlock_res.status_code == 200 and unlock_res.json()["locked"] is False


def test_hmac_execute_and_approval_gate():
    assert client.post("/execute", json={"action": "ci_diagnose", "payload": {}}, headers=AUTH).status_code == 403

    body = {"action": "ci_diagnose", "payload": {}}
    headers, raw = _signed_headers("POST", "/execute", body)
    headers["Content-Type"] = "application/json"
    res = client.post("/execute", content=raw, headers=headers)
    assert res.status_code == 200 and res.json()["result"]["ok"] is True

    # Sensitive action requires approval first
    sens_body = {"action": "mcp_write", "payload": {"target": "demo"}}
    s_headers, s_raw = _signed_headers("POST", "/execute", sens_body)
    s_headers["Content-Type"] = "application/json"
    gate = client.post("/execute", content=s_raw, headers=s_headers).json()
    assert gate["status"] == "approval_required"
    aid = gate["approval_id"]

    # Approve with HMAC
    apr_body = {"approval_id": aid, "approve": True}
    a_headers, a_raw = _signed_headers("POST", "/approvals/approve", apr_body)
    a_headers["Content-Type"] = "application/json"
    assert client.post("/approvals/approve", content=a_raw, headers=a_headers).json()["approved"] is True

    # Re-execute with approval_id
    sens_body["approval_id"] = aid
    s2_headers, s2_raw = _signed_headers("POST", "/execute", sens_body)
    s2_headers["Content-Type"] = "application/json"
    done = client.post("/execute", content=s2_raw, headers=s2_headers).json()
    assert done["status"] == "completed"


def test_mcp_and_tts_fallbacks():
    connectors = client.get("/mcp/connectors", headers=AUTH).json()["connectors"]
    assert {c["id"] for c in connectors} >= {"apper", "scite", "github_ops"}

    # Read connector hits offline fallback cleanly when endpoint URL unset
    mcp_body = {"connector": "scite", "tool": "search", "arguments": {"q": "hmac"}}
    headers, raw = _signed_headers("POST", "/mcp/call", mcp_body)
    headers["Content-Type"] = "application/json"
    out = client.post("/mcp/call", content=raw, headers=headers).json()
    assert out["status"] == "fallback"

    tts = client.post("/tts", json={"text": "Namaste Altron"}, headers=AUTH).json()
    assert tts["ok"] is False and tts["fallback"] == "device_tts"


def test_skills_and_ci_diagnostics():
    skills = client.get("/skills").json()["skills"]
    assert {s["id"] for s in skills} == {
        "emergency_lockdown",
        "mcp_bridge",
        "hindi_3d_shorts",
        "elevenlabs_tts",
        "defensive_sec_lab",
    }
    diag = client.get("/ci/diagnose", headers=AUTH).json()
    assert diag["ok"] is True


def test_sync_without_database():
    if not main.db.enabled():
        assert client.post("/sync", json={}, headers=AUTH).status_code == 503


def test_task_kind():
    assert main.providers.task_kind("fix my python script", "OMEGA") == "code"
    assert main.providers.task_kind("write a reel script", "MEDIA") == "fast"
    assert main.providers.task_kind("hello", "OMEGA", "code") == "code"


def test_provider_fallback_and_personas(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "a")
    monkeypatch.setenv("OPENAI_API_KEY", "o")
    seen_systems = []

    def fake(pid, system, *_):
        seen_systems.append(system)
        if pid == "anthropic":
            raise TimeoutError
        return "from " + pid

    monkeypatch.setattr(main.providers, "call", fake)
    data = client.post("/run", json={"command": "debug this", "persona": "ethical_hacking"}, headers=AUTH).json()
    assert data["provider"] == "GPT-6.3 Astra"
    assert data["persona"] == "ethical_hacking"
    assert any("Ethical Hacking" in s for s in seen_systems)
    assert data["failures"] == ["Claude Fable 5.2: TimeoutError"]


def test_startup_and_routes_with_all_keys_empty(monkeypatch):
    for var in (
        "GEMINI_API_KEY",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "DEEPSEEK_API_KEY",
        "ELEVENLABS_API_KEY",
        "ALTRON_OWNER_TOKEN",
        "ALTRON_HMAC_SECRET",
    ):
        monkeypatch.setenv(var, "")
    monkeypatch.setattr(executor_api, "OWNER_TOKEN", "")
    monkeypatch.setattr(executor_api, "HMAC_SECRET", "")

    with TestClient(executor_api.app) as empty_client:
        health = empty_client.get("/health")
        assert health.status_code == 200
        body = health.json()
        assert body["ok"] is True
        assert all(v is False for v in body["optional_keys"].values())
        assert empty_client.get("/agents").status_code == 200
        assert empty_client.get("/skills").status_code == 200
        # Unconfigured owner-only route cleanly returns 503 JSON, never crashing
        assert empty_client.get("/status").status_code == 503

