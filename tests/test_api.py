import os

os.environ["ALTRON_OWNER_TOKEN"] = "test-token"
for name in ("OPENAI", "ANTHROPIC", "GEMINI", "DEEPSEEK"):
    os.environ.pop(name + "_API_KEY", None)
os.environ.pop("CORE_WORKER_URL", None)

from fastapi.testclient import TestClient  # noqa: E402

import main  # noqa: E402

client = TestClient(main.app)
AUTH = {"X-Altron-Token": "test-token"}


def test_37_agents():
    assert len(main.SQUADS) == 7
    assert sum(map(len, main.SQUADS.values())) + 1 == 37


def test_routing():
    assert main.route("debug my webview")[0] == "CODE"
    assert main.route("hello there") == ("OMEGA", "ALTRON-OMEGA")
    assert main.route("hello", "SEC")[0] == "SEC"


def test_token_required():
    assert client.post("/run", json={"command": "hi"}).status_code == 401
    assert client.post("/run", json={"command": "hi"}, headers=AUTH).status_code == 200


def test_firewall_and_lockdown():
    assert client.post("/run", json={"command": "rm -rf /"}, headers=AUTH).json()["blocked"]
    client.post("/lockdown", json={"locked": True}, headers=AUTH)
    assert client.post("/run", json={"command": "hi"}, headers=AUTH).json()["blocked"]
    client.post("/lockdown", json={"locked": False}, headers=AUTH)


def test_sync_without_database():
    if not main.db.enabled():
        assert client.post("/sync", json={}, headers=AUTH).status_code == 503


def test_sync_with_database():
    if not main.db.enabled():
        return
    note = {"id": "t1", "time": 1, "updated": 2, "text": "new"}
    client.post("/sync", json={"notes": [note]}, headers=AUTH)
    older = {**note, "updated": 1, "text": "old"}
    rows = client.post("/sync", json={"notes": [older]}, headers=AUTH).json()["notes"]
    assert [r["text"] for r in rows if r["id"] == "t1"] == ["new"]
    gone = {**note, "updated": 3, "deleted": True}
    rows = client.post("/sync", json={"notes": [gone]}, headers=AUTH).json()["notes"]
    assert [r["text"] for r in rows if r["id"] == "t1"] == [None]


def test_task_kind():
    assert main.providers.task_kind("fix my python script", "OMEGA") == "code"
    assert main.providers.task_kind("write a reel script", "MEDIA") == "fast"
    assert main.providers.task_kind("hello", "OMEGA", "code") == "code"


def test_provider_fallback(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "a")
    monkeypatch.setenv("OPENAI_API_KEY", "o")

    def fake(pid, *_):
        if pid == "anthropic":
            raise TimeoutError
        return "from " + pid

    monkeypatch.setattr(main.providers, "call", fake)
    data = client.post("/run", json={"command": "debug this"}, headers=AUTH).json()
    assert data["provider"] == "GPT-6.3 Astra" and data["failures"] == ["Claude Fable 5.2: TimeoutError"]
