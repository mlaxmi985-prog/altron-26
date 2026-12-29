"""ALTRON-26 cloud executor backend: multi-model routing, HMAC gates, lockdown, MCP & TTS."""
import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import time
import uuid
from collections import deque
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
from apscheduler.schedulers.background import BackgroundScheduler
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

import db
import providers

ROOT_DIR = Path(__file__).resolve().parent.parent
SKILLS_DIR = ROOT_DIR / "skills"

# ---------- Settings from environment variables (never hardcoded) ----------
OWNER_TOKEN = os.getenv("ALTRON_OWNER_TOKEN", "")
HMAC_SECRET = os.getenv("ALTRON_HMAC_SECRET", "")
GITHUB_REPO = os.getenv("GITHUB_REPO", "mlaxmi985-prog/altron-26")
WORKER_URL = os.getenv("CORE_WORKER_URL", "").rstrip("/")
HMAC_WINDOW_SEC = 300

# ---------- 37 agents: ALTRON-OMEGA supervisor + 36 squad agents ----------
CONFIG = json.loads((ROOT_DIR / "agents.json").read_text(encoding="utf-8"))
SQUADS = CONFIG["squads"]
OMEGA = CONFIG["supervisor"]
SQUAD_INFO = CONFIG.get("squad_info", {})
BLOCKED = re.compile(CONFIG["blocked"], re.I)

# ---------- Shared runtime state ----------
LOGS: deque[dict[str, str]] = deque(maxlen=300)
ACTIVE_TASKS: set[asyncio.Task[Any]] = set()
APPROVALS: dict[str, dict[str, Any]] = {}
STATE: dict[str, Any] = {
    "locked": False,
    "emergency_lockdown": False,
    "requests": 0,
    "started": time.time(),
    "persona": "friendly_beast",
    "tts_aborted_at": 0.0,
}

DEFAULT_MCP_CONNECTORS = {
    "apper": {
        "name": "Apper App Builder",
        "transport": "streamable-http",
        "scope": "write",
        "requires_approval": True,
        "endpoint_env": "MCP_APPER_URL",
        "description": "External app prototyping & deployment connector.",
    },
    "scite": {
        "name": "Scite Citation Assistant",
        "transport": "streamable-http",
        "scope": "read",
        "requires_approval": False,
        "endpoint_env": "MCP_SCITE_URL",
        "description": "Academic citation & literature verification bridge.",
    },
    "github_ops": {
        "name": "GitHub Write-Scoped Ops",
        "transport": "oauth-http",
        "scope": "write",
        "requires_approval": True,
        "endpoint_env": "MCP_GITHUB_URL",
        "description": "Repository dispatch, branch checks, and PR automation.",
    },
}

SENSITIVE_ACTIONS = {"mcp_write", "ci_dispatch", "repo_patch", "vault_purge", "system_exec"}


def _env_token() -> str:
    return os.getenv("ALTRON_OWNER_TOKEN", "") or OWNER_TOKEN


def _env_hmac_secret() -> str:
    return os.getenv("ALTRON_HMAC_SECRET", "") or HMAC_SECRET


def log(level: str, message: str) -> None:
    """Save a log line for GET /logs and print it for the host dashboard."""
    LOGS.append({
        "time": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "level": level,
        "message": message,
    })
    logging.getLogger("uvicorn.error").info("[%s] %s", level, message)
    db.add_log(level, message)


def _matches(words: str, text: str) -> int:
    return sum(
        len(w.split())
        for w in words.split("|")
        if re.search(r"(?<!\w)" + re.escape(w) + r"(?!\w)", text)
    )


def route(command: str, override: str | None = None) -> tuple[str, str]:
    """Keyword routing. ALTRON-OMEGA takes anything no squad claims."""
    text = command.lower()
    boss = (OMEGA["squad"], OMEGA["agent"])
    if override == OMEGA["squad"] or (override not in SQUADS and _matches(OMEGA["keywords"], text)):
        return boss
    squads = [override] if override in SQUADS else list(SQUADS)
    best = (override, next(iter(SQUADS[override])), 0) if override in SQUADS else (*boss, 0)
    for squad in squads:
        total, top_agent, top = 0, None, 0
        for agent, words in SQUADS[squad].items():
            hits = _matches(words, text)
            total += hits
            if hits > top:
                top_agent, top = agent, hits
        if total > best[2]:
            best = (squad, top_agent or next(iter(SQUADS[squad])), total)
    return best[0], best[1]


def compute_hmac_signature(secret: str, timestamp: str, method: str, path: str, body_bytes: bytes) -> str:
    body_hash = hashlib.sha256(body_bytes).hexdigest()
    canonical = f"{timestamp}.{method.upper()}.{path}.{body_hash}".encode("utf-8")
    return hmac.new(secret.encode("utf-8"), canonical, hashlib.sha256).hexdigest()


def _verify_hmac_headers(
    request: Request,
    body_bytes: bytes,
    x_altron_timestamp: str,
    x_altron_signature: str,
) -> None:
    secret = _env_hmac_secret()
    if not secret:
        raise HTTPException(503, "Set ALTRON_HMAC_SECRET on the server")
    if not x_altron_timestamp or not x_altron_signature:
        raise HTTPException(403, "Missing HMAC signature headers")
    try:
        ts = int(x_altron_timestamp)
    except ValueError as err:
        raise HTTPException(403, "Invalid HMAC timestamp") from err
    if abs(int(time.time()) - ts) > HMAC_WINDOW_SEC:
        raise HTTPException(403, "Expired HMAC timestamp")
    expected = compute_hmac_signature(secret, x_altron_timestamp, request.method, request.url.path, body_bytes)
    provided = x_altron_signature.removeprefix("sha256=").strip().lower()
    if not hmac.compare_digest(expected, provided):
        log("SEC", f"Rejected invalid HMAC signature on {request.url.path}")
        raise HTTPException(403, "Invalid HMAC-SHA256 signature")


def _abort_active_tasks() -> int:
    aborted = 0
    for task in list(ACTIVE_TASKS):
        if not task.done():
            task.cancel()
            aborted += 1
    STATE["tts_aborted_at"] = time.time()
    return aborted


# ---------- Background jobs ----------
def job_heartbeat() -> None:
    log(
        "INFO",
        f"Heartbeat: up {int(time.time() - STATE['started'])}s, "
        f"{STATE['requests']} requests, locked={STATE['locked']}, "
        f"emergency={STATE['emergency_lockdown']}",
    )


def job_health() -> None:
    problems = []
    if not providers.configured():
        problems.append("no AI provider key set")
    if not _env_token():
        problems.append("ALTRON_OWNER_TOKEN missing")
    if not _env_hmac_secret():
        problems.append("ALTRON_HMAC_SECRET missing")
    commit = os.getenv("RENDER_GIT_COMMIT") or os.getenv("RAILWAY_GIT_COMMIT_SHA")
    log(
        "WARN" if problems else "INFO",
        "Health: "
        + (", ".join(problems) or "all OK")
        + (f" | deployed commit {commit[:7]}" if commit else ""),
    )


def job_repo_sync() -> None:
    if STATE["locked"]:
        log("INFO", "Repo check skipped: system locked")
        return
    if not GITHUB_REPO:
        log("INFO", "Repo check skipped: GITHUB_REPO not set")
        return
    try:
        with httpx.Client(timeout=10.0, headers={"User-Agent": "altron-26"}) as client:
            res = client.get(f"https://api.github.com/repos/{GITHUB_REPO}/commits?per_page=1")
            res.raise_for_status()
            sha = res.json()[0]["sha"][:7]
            log("INFO", f"Repo latest commit: {sha}")
    except Exception as err:
        log("WARN", f"Repo check failed: {type(err).__name__}")


def run_ci_diagnostics() -> dict[str, Any]:
    """Autonomous CI/CD self-healing checks for build-apk.yml, package.json, requirements.txt."""
    issues: list[str] = []
    checks: dict[str, bool] = {}

    wf = ROOT_DIR / ".github" / "workflows" / "build-apk.yml"
    if wf.exists():
        text = wf.read_text(encoding="utf-8")
        checks["checkout_v4"] = "actions/checkout@v4" in text
        checks["setup_node_v4"] = "actions/setup-node@v4" in text
        checks["setup_java_v4"] = "actions/setup-java@v4" in text
        checks["deterministic_npm_ci"] = "npm ci" in text
        if not all(checks.values()):
            issues.append("Workflow actions or deterministic npm ci check failed")
    else:
        checks["workflow_exists"] = False
        issues.append("Missing .github/workflows/build-apk.yml")

    req_file = ROOT_DIR / "requirements.txt"
    if req_file.exists():
        req_text = req_file.read_text(encoding="utf-8").lower()
        for pkg in ("fastapi", "uvicorn", "pydantic", "httpx", "apscheduler"):
            ok = pkg in req_text
            checks[f"req_{pkg}"] = ok
            if not ok:
                issues.append(f"requirements.txt missing {pkg}")
    else:
        issues.append("Missing requirements.txt")

    pkg_lock = ROOT_DIR / "package-lock.json"
    checks["lockfile_present"] = pkg_lock.exists()
    if not pkg_lock.exists():
        issues.append("package-lock.json missing for deterministic npm ci")

    return {"ok": len(issues) == 0, "checks": checks, "issues": issues}


def job_ci_check() -> None:
    report = run_ci_diagnostics()
    log("INFO" if report["ok"] else "WARN", "CI self-check: " + ("OK" if report["ok"] else "; ".join(report["issues"])))


JOBS = {
    "heartbeat": job_heartbeat,
    "health": job_health,
    "repo_sync": job_repo_sync,
    "ci_check": job_ci_check,
}


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if db.enabled():
        try:
            STATE["locked"] = bool(db.get_setting("locked"))
            STATE["emergency_lockdown"] = bool(db.get_setting("emergency_lockdown"))
        except Exception as err:
            STATE["locked"] = True
            STATE["emergency_lockdown"] = True
            log("ERROR", f"Database unavailable, starting locked: {type(err).__name__}")
    scheduler = BackgroundScheduler(timezone="UTC")
    scheduler.add_job(job_heartbeat, "interval", minutes=5)
    scheduler.add_job(job_health, "interval", minutes=15)
    scheduler.add_job(job_repo_sync, "cron", minute=0)
    scheduler.add_job(job_ci_check, "interval", minutes=30)
    scheduler.start()
    log("INFO", "ALTRON-26 executor API started")
    job_health()
    yield
    _abort_active_tasks()
    scheduler.shutdown(wait=False)


app = FastAPI(title="ALTRON-26 Executor API", version="2.0.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


def token_ok(token: str) -> bool:
    expected = _env_token()
    if not expected:
        return False
    if WORKER_URL:
        try:
            with httpx.Client(timeout=0.5) as client:
                res = client.post(WORKER_URL + "/verify", json={"token": token})
                if res.status_code == 200:
                    return res.json().get("ok") is True
        except Exception:
            pass
    return hmac.compare_digest(token.encode("utf-8"), expected.encode("utf-8"))


def owner(x_altron_token: str = Header(default="")) -> str:
    """Single-owner control. With no token configured, everything stays closed."""
    if not _env_token():
        raise HTTPException(503, "Set ALTRON_OWNER_TOKEN on the server")
    if not token_ok(x_altron_token):
        raise HTTPException(401, "Wrong owner token")
    return x_altron_token


async def require_hmac(
    request: Request,
    x_altron_timestamp: str = Header(default=""),
    x_altron_signature: str = Header(default=""),
) -> bytes:
    body = await request.body()
    _verify_hmac_headers(request, body, x_altron_timestamp, x_altron_signature)
    return body


# ---------- Schemas ----------
class Turn(BaseModel):
    command: str = Field(max_length=4000)
    reply: str = Field(default="", max_length=8000)


class RunRequest(BaseModel):
    command: str = Field(min_length=1, max_length=4000)
    squad: str | None = None
    mode: str | None = None
    persona: str | None = None
    history: list[Turn] = Field(default_factory=list, max_length=6)


class LockRequest(BaseModel):
    locked: bool


class ExecuteRequest(BaseModel):
    action: str = Field(min_length=1, max_length=100)
    payload: dict[str, Any] = Field(default_factory=dict)
    approval_id: str | None = None


class ApprovalCreateRequest(BaseModel):
    action: str = Field(min_length=1, max_length=100)
    summary: str = Field(default="", max_length=500)
    payload: dict[str, Any] = Field(default_factory=dict)


class ApprovalConfirmRequest(BaseModel):
    approval_id: str = Field(min_length=1, max_length=64)
    approve: bool = True


class McpCallRequest(BaseModel):
    connector: str = Field(min_length=1, max_length=64)
    tool: str = Field(min_length=1, max_length=120)
    arguments: dict[str, Any] = Field(default_factory=dict)
    approval_id: str | None = None


class TtsRequest(BaseModel):
    text: str = Field(min_length=1, max_length=3500)
    voice_id: str | None = None
    style: str = Field(default="friendly_beast", max_length=64)


class Box(BaseModel):
    iv: str = Field(max_length=64)
    data: str = Field(max_length=200000)


class Note(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    time: int = Field(ge=0, lt=10**14)
    updated: int = Field(ge=0, lt=10**14)
    deleted: bool = False
    text: str | None = Field(default=None, max_length=100000)
    enc: Box | None = None


class Keys(BaseModel):
    salt: str = Field(max_length=64)
    check: Box


class SyncRequest(BaseModel):
    notes: list[Note] = Field(default_factory=list, max_length=2000)
    keys: Keys | None = None


# ---------- Core & Ops Routes ----------
@app.get("/")
@app.get("/health")
def health():
    return {
        "ok": True,
        "service": ROOT_DIR.name,
        "version": "2.0.0",
        "locked": STATE["locked"],
        "emergency_lockdown": STATE["emergency_lockdown"],
        "optional_keys": {
            "gemini": bool(providers.key_for("gemini")),
            "openai": bool(providers.key_for("openai")),
            "anthropic": bool(providers.key_for("anthropic")),
            "elevenlabs": bool(providers.key_for("elevenlabs")),
            "owner_token": bool(_env_token()),
            "hmac_secret": bool(_env_hmac_secret()),
        },
    }


@app.get("/status", dependencies=[Depends(owner)])
def status():
    return {
        "locked": STATE["locked"],
        "emergency_lockdown": STATE["emergency_lockdown"],
        "requests": STATE["requests"],
        "ai": bool(providers.configured()),
        "providers": providers.configured(),
        "tts": providers.tts_configured(),
        "hmac_configured": bool(_env_hmac_secret()),
        "database": db.enabled(),
        "persona": STATE["persona"],
        "uptime": int(time.time() - STATE["started"]),
    }


@app.get("/logs", dependencies=[Depends(owner)])
def logs(limit: int = 50):
    return {"logs": list(LOGS)[-max(1, min(limit, 300)):]}


@app.get("/agents")
def agents():
    return {
        "supervisor": OMEGA,
        "squads": SQUADS,
        "squad_info": SQUAD_INFO,
        "total_agents": 1 + sum(len(v) for v in SQUADS.values()),
    }


@app.get("/skills")
def list_skills():
    items = []
    if SKILLS_DIR.exists():
        for path in sorted(SKILLS_DIR.glob("*.md")):
            first_line = path.read_text(encoding="utf-8").splitlines()[0] if path.stat().st_size else path.stem
            items.append({"id": path.stem, "file": f"skills/{path.name}", "title": first_line.lstrip("# ").strip()})
    return {"skills": items}


@app.get("/ci/diagnose", dependencies=[Depends(owner)])
def ci_diagnose():
    return run_ci_diagnostics()


# ---------- Emergency Lockdown & Firewall ----------
def _persist_lock_state() -> None:
    if db.enabled():
        try:
            db.set_setting("locked", STATE["locked"])
            db.set_setting("emergency_lockdown", STATE["emergency_lockdown"])
        except Exception as err:
            log("ERROR", f"Lock state not saved: {type(err).__name__}")


@app.post("/emergency-lockdown", dependencies=[Depends(owner)])
def emergency_lockdown():
    aborted = _abort_active_tasks()
    STATE["locked"] = True
    STATE["emergency_lockdown"] = True
    APPROVALS.clear()
    _persist_lock_state()
    log("SEC", f"EMERGENCY_LOCKDOWN activated (aborted_tasks={aborted})")
    return {
        "locked": True,
        "emergency_lockdown": True,
        "aborted_tasks": aborted,
        "unlock_requires": "ALTRON_OWNER_TOKEN + HMAC-SHA256",
    }


@app.post("/unlock", dependencies=[Depends(owner), Depends(require_hmac)])
def unlock():
    STATE["locked"] = False
    STATE["emergency_lockdown"] = False
    _persist_lock_state()
    log("SEC", "EMERGENCY_LOCKDOWN unlocked via HMAC-SHA256")
    return {"locked": False, "emergency_lockdown": False}


@app.post("/lockdown", dependencies=[Depends(owner)])
async def lockdown(
    body: LockRequest,
    request: Request,
    x_altron_timestamp: str = Header(default=""),
    x_altron_signature: str = Header(default=""),
):
    if not body.locked and STATE["emergency_lockdown"]:
        raw = await request.body()
        _verify_hmac_headers(request, raw, x_altron_timestamp, x_altron_signature)
        STATE["emergency_lockdown"] = False
    STATE["locked"] = body.locked
    if body.locked:
        _abort_active_tasks()
    _persist_lock_state()
    log("SEC", "Lockdown ON" if body.locked else "Lockdown OFF")
    return {"locked": STATE["locked"], "emergency_lockdown": STATE["emergency_lockdown"]}


# ---------- Approval Gates & HMAC Executor ----------
def _make_approval(action: str, summary: str, payload: dict[str, Any]) -> dict[str, Any]:
    aid = "apr_" + uuid.uuid4().hex[:12]
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()
    record = {
        "approval_id": aid,
        "action": action,
        "summary": summary or f"Execute {action}",
        "payload_hash": digest,
        "approved": False,
        "created_at": int(time.time()),
        "expires_at": int(time.time()) + 600,
    }
    APPROVALS[aid] = record
    return record


def _consume_approval(approval_id: str | None, action: str, payload: dict[str, Any]) -> bool:
    if not approval_id or approval_id not in APPROVALS:
        return False
    rec = APPROVALS[approval_id]
    if not rec["approved"] or rec["expires_at"] < int(time.time()):
        return False
    if rec["action"] != action:
        return False
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()
    if not hmac.compare_digest(rec["payload_hash"], digest):
        return False
    del APPROVALS[approval_id]
    return True


@app.post("/approvals/request", dependencies=[Depends(owner)])
def request_approval(body: ApprovalCreateRequest):
    if STATE["locked"]:
        raise HTTPException(423, "System is locked")
    rec = _make_approval(body.action, body.summary, body.payload)
    log("SEC", f"Approval requested: {rec['approval_id']} ({body.action})")
    return rec


@app.post("/approvals/approve", dependencies=[Depends(owner), Depends(require_hmac)])
def approve_action(body: ApprovalConfirmRequest):
    if STATE["locked"]:
        raise HTTPException(423, "System is locked")
    rec = APPROVALS.get(body.approval_id)
    if not rec:
        raise HTTPException(404, "Approval request not found")
    if rec["expires_at"] < int(time.time()):
        del APPROVALS[body.approval_id]
        raise HTTPException(410, "Approval request expired")
    if not body.approve:
        del APPROVALS[body.approval_id]
        log("SEC", f"Approval denied: {body.approval_id}")
        return {"approval_id": body.approval_id, "approved": False}
    rec["approved"] = True
    log("SEC", f"Approval granted via HMAC: {body.approval_id}")
    return {"approval_id": body.approval_id, "approved": True, "action": rec["action"]}


@app.post("/execute", dependencies=[Depends(owner), Depends(require_hmac)])
def execute_action(body: ExecuteRequest):
    if STATE["locked"] or STATE["emergency_lockdown"]:
        raise HTTPException(423, "EMERGENCY_LOCKDOWN active: privileged actions blocked")
    serialized = json.dumps(body.payload, sort_keys=True)
    if BLOCKED.search(body.action + " " + serialized):
        log("SEC", f"Blocked destructive executor payload for {body.action}")
        raise HTTPException(403, "Guard firewall blocked destructive payload")
    if body.action in SENSITIVE_ACTIONS and not _consume_approval(body.approval_id, body.action, body.payload):
        pending = _make_approval(body.action, f"Privileged action: {body.action}", body.payload)
        return {
            "status": "approval_required",
            "approved": False,
            "approval_id": pending["approval_id"],
            "message": "Explicit HMAC approval required before executing sensitive action.",
        }
    log("EXEC", f"Executed HMAC-verified action: {body.action}")
    if body.action == "ci_diagnose":
        return {"status": "completed", "action": body.action, "result": run_ci_diagnostics()}
    if body.action == "health_check":
        job_health()
        return {"status": "completed", "action": body.action, "result": {"ok": True}}
    return {"status": "completed", "action": body.action, "result": {"accepted": True, "payload_keys": sorted(body.payload)}}


# ---------- MCP Connector Bridge ----------
def _mcp_registry() -> dict[str, dict[str, Any]]:
    custom_raw = os.getenv("ALTRON_MCP_ENDPOINTS", "")
    custom = {}
    if custom_raw:
        try:
            custom = json.loads(custom_raw)
        except Exception:
            custom = {}
    out = {}
    for cid, meta in DEFAULT_MCP_CONNECTORS.items():
        url = custom.get(cid) or os.getenv(meta["endpoint_env"], "")
        out[cid] = {
            "id": cid,
            "name": meta["name"],
            "transport": meta["transport"],
            "scope": meta["scope"],
            "requires_approval": meta["requires_approval"],
            "configured": bool(url and url.startswith("https://")),
            "description": meta["description"],
            "_url": url,
        }
    return out


@app.get("/mcp/connectors", dependencies=[Depends(owner)])
def mcp_connectors():
    reg = _mcp_registry()
    return {
        "connectors": [
            {k: v for k, v in item.items() if not k.startswith("_")}
            for item in reg.values()
        ]
    }


@app.post("/mcp/call", dependencies=[Depends(owner), Depends(require_hmac)])
def mcp_call(body: McpCallRequest):
    if STATE["locked"] or STATE["emergency_lockdown"]:
        raise HTTPException(423, "System is locked")
    reg = _mcp_registry()
    spec = reg.get(body.connector)
    if not spec:
        raise HTTPException(404, f"Unknown MCP connector: {body.connector}")
    if spec["requires_approval"] and not _consume_approval(
        body.approval_id, f"mcp:{body.connector}", {"tool": body.tool, "arguments": body.arguments}
    ):
        pending = _make_approval(
            f"mcp:{body.connector}",
            f"MCP {spec['scope']} call {body.connector}.{body.tool}",
            {"tool": body.tool, "arguments": body.arguments},
        )
        return {
            "status": "approval_required",
            "connector": body.connector,
            "tool": body.tool,
            "approval_id": pending["approval_id"],
        }
    url = spec["_url"]
    if not url or not url.startswith("https://"):
        log("WARN", f"MCP fallback: {body.connector} endpoint not configured")
        return {
            "status": "fallback",
            "connector": body.connector,
            "tool": body.tool,
            "message": f"Connector '{body.connector}' offline fallback: set {DEFAULT_MCP_CONNECTORS[body.connector]['endpoint_env']} (https://) to enable live Streamable HTTP calls.",
        }
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    oauth = os.getenv("ALTRON_MCP_OAUTH_TOKEN", "")
    if oauth:
        headers["Authorization"] = f"Bearer {oauth}"
    try:
        with httpx.Client(timeout=15.0, follow_redirects=False) as client:
            res = client.post(
                url,
                headers=headers,
                json={"jsonrpc": "2.0", "id": uuid.uuid4().hex[:8], "method": "tools/call", "params": {"name": body.tool, "arguments": body.arguments}},
            )
            res.raise_for_status()
            return {"status": "ok", "connector": body.connector, "tool": body.tool, "result": res.json()}
    except Exception as err:
        log("WARN", f"MCP {body.connector} fallback ({type(err).__name__})")
        return {
            "status": "fallback",
            "connector": body.connector,
            "tool": body.tool,
            "message": f"MCP connector timed out or returned {providers.reason(err)}; fallback activated.",
        }


# ---------- ElevenLabs Voice & TTS ----------
@app.post("/tts", dependencies=[Depends(owner)])
def tts_synthesize(body: TtsRequest):
    if STATE["locked"] or STATE["emergency_lockdown"]:
        raise HTTPException(423, "TTS blocked while EMERGENCY_LOCKDOWN is active")
    audio, err = providers.synthesize_elevenlabs(body.text, body.voice_id)
    if audio:
        log("TTS", f"ElevenLabs synthesized {len(body.text)} chars")
        return {
            "ok": True,
            "provider": "elevenlabs",
            "mime": "audio/mpeg",
            "audio_base64": base64.b64encode(audio).decode("ascii"),
        }
    log("WARN", f"TTS fallback: {err}")
    return {
        "ok": False,
        "fallback": "device_tts",
        "reason": err or "fallback",
        "text": body.text,
    }


# ---------- Vault Sync & Automation ----------
def need_db() -> None:
    if not db.enabled():
        raise HTTPException(503, "Cloud sync needs DATABASE_URL on the server")
    if STATE["locked"]:
        raise HTTPException(423, "System is locked")


@app.get("/sync/keys", dependencies=[Depends(owner)])
def sync_keys():
    need_db()
    try:
        return {"keys": db.get_setting("vault_keys")}
    except Exception as err:
        raise HTTPException(502, f"Database error ({type(err).__name__})")


@app.post("/sync", dependencies=[Depends(owner)])
def sync(body: SyncRequest):
    need_db()
    notes = [n.model_dump() for n in body.notes]
    try:
        stored = db.get_setting("vault_keys")
        if any(n["enc"] for n in notes) and stored and (not body.keys or body.keys.salt != stored["salt"]):
            raise HTTPException(409, "Encrypted notes use a different passphrase setup")
        merged = db.sync_notes(notes, body.keys.model_dump() if body.keys else None)
        keys = db.get_setting("vault_keys")
    except HTTPException:
        raise
    except Exception as err:
        log("ERROR", f"Sync failed: {type(err).__name__}")
        raise HTTPException(502, f"Database error ({type(err).__name__})")
    log("SYNC", f"Vault synced ({len(merged)} rows)")
    return {"notes": merged, "keys": keys}


@app.post("/automation/{job}", dependencies=[Depends(owner)])
def automation(job: str):
    if job not in JOBS:
        raise HTTPException(404, "Unknown job")
    if STATE["locked"]:
        raise HTTPException(423, "System is locked")
    JOBS[job]()
    return {"ran": job}


def _persona_prompt(persona: str | None) -> str:
    if persona == "ethical_hacking":
        return (
            "Mode: Ethical Hacking & Security AI (defensive tutor & sandboxed lab assistant). "
            "Focus on threat modeling, OWASP checklists, secure code review, network concepts, and non-destructive lab verification only."
        )
    return (
        "Mode: Friendly Beast Mode (F.R.I.D.A.Y. / Maya style). "
        "Warm, concise, voice-first daily assistant supporting English, Hindi, and Hinglish."
    )


@app.post("/run", dependencies=[Depends(owner)])
def run(body: RunRequest):
    squad, agent = route(body.command, body.squad)
    persona = body.persona if body.persona in ("friendly_beast", "ethical_hacking") else STATE["persona"]
    STATE["persona"] = persona
    base = {"squad": squad, "agent": agent, "persona": persona}
    if STATE["locked"] or STATE["emergency_lockdown"]:
        return {**base, "reply": "Lockdown is active. Unlock with Owner Token + HMAC to continue.", "blocked": True}
    if BLOCKED.search(body.command):
        log("SEC", "Blocked a destructive command")
        return {**base, "reply": "Guard firewall blocked this destructive command.", "blocked": True}
    STATE["requests"] += 1
    log("RUN", f"{squad}/{agent} [{persona}] ({len(body.command)} chars)")
    if not providers.configured():
        return {
            **base,
            "failed": True,
            "reply": "",
            "failures": ["no provider key set on the server"],
        }
    if squad == OMEGA["squad"]:
        roster = "; ".join(f"{name}: {', '.join(agents)}" for name, agents in SQUADS.items())
        role = (
            "You are ALTRON-OMEGA, the master supervisor (37th meta-agent). Handle general requests and "
            f"break large ones into steps for these 7 squads: {roster}."
        )
    else:
        role = f"You are ALTRON, acting as the '{agent}' agent of the {squad} squad."
    system = (
        f"{role} {_persona_prompt(persona)} Reply briefly in the user's language. "
        "You cannot directly run local device commands, so never claim that you did. "
        "For security topics, help only with defensive work and authorized sandboxed labs."
    )
    turns = [(t.command, t.reply) for t in body.history]
    effective_mode = "code" if persona == "ethical_hacking" and body.mode != "fast" else body.mode
    kind = providers.task_kind(body.command, squad, effective_mode)
    name, reply, failures = providers.ask(kind, system, turns, body.command)
    if failures:
        log("ERROR", "Provider failures: " + "; ".join(failures))
    return {**base, "reply": reply, "provider": name, "failures": failures, "failed": name is None}
