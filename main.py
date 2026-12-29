"""ALTRON cloud backend: squad routing, Gemini replies, background automation."""
import hmac
import json
import logging
import os
import re
import time
import urllib.request
from collections import deque
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

from apscheduler.schedulers.background import BackgroundScheduler
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

import db
import providers

# ---------- Settings from environment variables ----------
OWNER_TOKEN = os.getenv("ALTRON_OWNER_TOKEN", "")
GITHUB_REPO = os.getenv("GITHUB_REPO", "")  # "user/altron" (public repo)

# ---------- 37 agents: ALTRON-OMEGA supervisor + 36 squad agents ----------
CONFIG = json.loads((Path(__file__).parent / "agents.json").read_text(encoding="utf-8"))
SQUADS = CONFIG["squads"]
OMEGA = CONFIG["supervisor"]
BLOCKED = re.compile(CONFIG["blocked"], re.I)
WORKER_URL = os.getenv("CORE_WORKER_URL", "").rstrip("/")  # optional Rust worker

# ---------- Shared state (kept in memory, resets on restart) ----------
LOGS = deque(maxlen=200)
STATE = {"locked": False, "requests": 0, "started": time.time()}


def log(level, message):
    """Save a log line for GET /logs and print it for the host dashboard."""
    LOGS.append({"time": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                 "level": level, "message": message})
    logging.getLogger("uvicorn.error").info("[%s] %s", level, message)
    db.add_log(level, message)


def _matches(words, text):
    return sum(len(w.split()) for w in words.split("|")
               if re.search(r"(?<!\w)" + re.escape(w) + r"(?!\w)", text))


def route(command, override=None):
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
            best = (squad, top_agent, total)
    return best[0], best[1]


# ---------- Background jobs ----------
def job_heartbeat():
    log("INFO", f"Heartbeat: up {int(time.time() - STATE['started'])}s, "
                f"{STATE['requests']} requests, locked={STATE['locked']}")


def job_health():
    problems = []
    if not providers.configured():
        problems.append("no AI provider key set")
    if not OWNER_TOKEN:
        problems.append("ALTRON_OWNER_TOKEN missing")
    commit = os.getenv("RENDER_GIT_COMMIT") or os.getenv("RAILWAY_GIT_COMMIT_SHA")
    log("WARN" if problems else "INFO",
        "Health: " + (", ".join(problems) or "all OK") +
        (f" | deployed commit {commit[:7]}" if commit else ""))


def job_repo_sync():
    if not GITHUB_REPO:
        log("INFO", "Repo check skipped: GITHUB_REPO not set")
        return
    try:
        req = urllib.request.Request(
            f"https://api.github.com/repos/{GITHUB_REPO}/commits?per_page=1",
            headers={"User-Agent": "altron"})
        with urllib.request.urlopen(req, timeout=10) as res:
            log("INFO", f"Repo latest commit: {json.load(res)[0]['sha'][:7]}")
    except Exception as err:  # a failed check must never stop the server
        log("WARN", f"Repo check failed: {type(err).__name__}")


JOBS = {"heartbeat": job_heartbeat, "health": job_health, "repo_sync": job_repo_sync}


@asynccontextmanager
async def lifespan(_app):
    if db.enabled():  # lockdown survives restarts when a database is configured
        try:
            STATE["locked"] = bool(db.get_setting("locked"))
        except Exception as err:
            STATE["locked"] = True  # fail closed
            log("ERROR", f"Database unavailable, starting locked: {type(err).__name__}")
    scheduler = BackgroundScheduler(timezone="UTC")
    scheduler.add_job(job_heartbeat, "interval", minutes=5)
    scheduler.add_job(job_health, "interval", minutes=15)
    scheduler.add_job(job_repo_sync, "cron", minute=0)  # every hour
    scheduler.start()
    log("INFO", "ALTRON backend started")
    job_health()
    yield
    scheduler.shutdown(wait=False)


app = FastAPI(title="ALTRON", lifespan=lifespan)
# CORS: the Android WebView has its own origin. Access is protected by the token.
app.add_middleware(CORSMiddleware, allow_origins=["*"],
                   allow_methods=["*"], allow_headers=["*"])


def token_ok(token):
    """Ask the Rust worker if configured; otherwise compare here (constant time)."""
    if WORKER_URL:
        try:
            req = urllib.request.Request(
                WORKER_URL + "/verify", data=json.dumps({"token": token}).encode(),
                headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=0.5) as res:
                return json.load(res)["ok"] is True
        except Exception:
            pass  # worker down: fall back to the built-in check
    return hmac.compare_digest(token.encode(), OWNER_TOKEN.encode())


def owner(x_altron_token: str = Header(default="")):
    """Single-owner control. With no token configured, everything stays closed."""
    if not OWNER_TOKEN:
        raise HTTPException(503, "Set ALTRON_OWNER_TOKEN on the server")
    if not token_ok(x_altron_token):
        raise HTTPException(401, "Wrong owner token")


class Turn(BaseModel):
    command: str = Field(max_length=4000)
    reply: str = Field(default="", max_length=8000)


class RunRequest(BaseModel):
    command: str = Field(min_length=1, max_length=4000)
    squad: str | None = None
    mode: str | None = None
    history: list[Turn] = Field(default_factory=list, max_length=6)


class LockRequest(BaseModel):
    locked: bool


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


@app.get("/")
@app.get("/health")
def health():
    return {"ok": True, "service": "altron"}


@app.get("/status", dependencies=[Depends(owner)])
def status():
    return {"locked": STATE["locked"], "requests": STATE["requests"],
            "ai": bool(providers.configured()), "providers": providers.configured(), "database": db.enabled(),
            "uptime": int(time.time() - STATE["started"])}


@app.get("/logs", dependencies=[Depends(owner)])
def logs(limit: int = 50):
    return {"logs": list(LOGS)[-max(1, min(limit, 200)):]}


@app.post("/lockdown", dependencies=[Depends(owner)])
def lockdown(body: LockRequest):
    STATE["locked"] = body.locked
    if db.enabled():
        try:
            db.set_setting("locked", body.locked)
        except Exception as err:
            log("ERROR", f"Lock state not saved: {type(err).__name__}")
    log("SEC", "Lockdown ON" if body.locked else "Lockdown OFF")
    return {"locked": STATE["locked"]}


def need_db():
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
    """Manual trigger; also usable as a webhook from another service."""
    if job not in JOBS:
        raise HTTPException(404, "Unknown job")
    if STATE["locked"]:
        raise HTTPException(423, "System is locked")
    JOBS[job]()
    return {"ran": job}


@app.post("/run", dependencies=[Depends(owner)])
def run(body: RunRequest):
    squad, agent = route(body.command, body.squad)
    base = {"squad": squad, "agent": agent}
    if STATE["locked"]:
        return {**base, "reply": "Lockdown is active. Unlock to continue.", "blocked": True}
    if BLOCKED.search(body.command):
        log("SEC", "Blocked a destructive command")
        return {**base, "reply": "Guard firewall blocked this destructive command.", "blocked": True}
    STATE["requests"] += 1
    log("RUN", f"{squad}/{agent} ({len(body.command)} chars)")  # text is not logged
    if not providers.configured():
        return {**base, "failed": True, "reply": "",
                "failures": ["no provider key set on the server"]}
    if squad == OMEGA["squad"]:
        roster = "; ".join(f"{name}: {', '.join(agents)}" for name, agents in SQUADS.items())
        role = ("You are ALTRON-OMEGA, the master supervisor. Handle general requests and "
                f"break large ones into steps for these squads: {roster}.")
    else:
        role = f"You are ALTRON, acting as the '{agent}' agent of the {squad} squad."
    system = (role + " Reply briefly in the user's language. You cannot run commands "
              "or change devices, so never claim that you did. For security topics, "
              "help with defensive work and the user's own lab only.")
    turns = [(t.command, t.reply) for t in body.history]
    kind = providers.task_kind(body.command, squad, body.mode)
    name, reply, failures = providers.ask(kind, system, turns, body.command)
    if failures:
        log("ERROR", "Provider failures: " + "; ".join(failures))
    return {**base, "reply": reply, "provider": name, "failures": failures, "failed": name is None}
