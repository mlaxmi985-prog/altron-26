"""Minimal self-contained ALTRON FastAPI runner. All API keys are optional at startup."""
import hashlib
import hmac
import os
import time
from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

OWNER_TOKEN = os.getenv("ALTRON_OWNER_TOKEN", "")
HMAC_SECRET = os.getenv("ALTRON_HMAC_SECRET", "")
STARTED = time.time()
STATE = {"lockdown": False, "auto_runs": []}

app = FastAPI(title="ALTRON 26 Runner", version="2.6.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


class RunRequest(BaseModel):
    command: str = Field(min_length=1, max_length=4000)
    squad: str | None = None
    persona: str | None = None


class AutomationRunRequest(BaseModel):
    rule_id: str = Field(min_length=1, max_length=120)
    name: str = Field(default="Automation Rule", max_length=200)
    trigger: str = Field(default="manual", max_length=200)
    action: str = Field(default="", max_length=500)


class McpCallRequest(BaseModel):
    connector: str = Field(min_length=1, max_length=120)
    tool: str = Field(min_length=1, max_length=120)
    approved: bool = False


def _verify_auth(x_altron_token: str, x_altron_signature: str, sign_payload: str = "") -> None:
    if OWNER_TOKEN and not hmac.compare_digest(x_altron_token.encode(), OWNER_TOKEN.encode()):
        raise HTTPException(401, "Invalid owner token")
    if HMAC_SECRET and sign_payload:
        expected = "sha256=" + hmac.new(HMAC_SECRET.encode(), sign_payload.encode(), hashlib.sha256).hexdigest()
        sig = x_altron_signature.strip().lower()
        if not sig.startswith("sha256="):
            sig = "sha256=" + sig
        if not hmac.compare_digest(sig.encode(), expected.encode()):
            raise HTTPException(403, "Invalid HMAC-SHA256 signature")


@app.get("/")
@app.get("/health")
def health():
    return {
        "ok": True,
        "service": "altron-26",
        "lockdown": STATE["lockdown"],
        "uptime": int(time.time() - STARTED),
        "auto_runs": len(STATE["auto_runs"]),
        "optional_keys": {
            "gemini": bool(os.getenv("GEMINI_API_KEY")),
            "openai": bool(os.getenv("OPENAI_API_KEY")),
            "anthropic": bool(os.getenv("ANTHROPIC_API_KEY")),
            "elevenlabs": bool(os.getenv("ELEVENLABS_API_KEY")),
            "owner_token": bool(OWNER_TOKEN),
            "hmac_secret": bool(HMAC_SECRET),
        },
    }


@app.post("/lockdown")
def activate_lockdown(
    x_altron_token: str = Header(default=""),
    x_altron_signature: str = Header(default=""),
):
    _verify_auth(x_altron_token, x_altron_signature, "lockdown" if x_altron_signature else "")
    STATE["lockdown"] = True
    return {"ok": True, "state": "EMERGENCY_LOCKDOWN"}


@app.post("/unlock")
def deactivate_lockdown(
    x_altron_token: str = Header(default=""),
    x_altron_signature: str = Header(default=""),
):
    _verify_auth(x_altron_token, x_altron_signature, "unlock")
    STATE["lockdown"] = False
    return {"ok": True, "state": "READY"}


@app.post("/run")
def run(body: RunRequest, x_altron_token: str = Header(default="")):
    _verify_auth(x_altron_token, "")
    if STATE["lockdown"]:
        raise HTTPException(423, "EMERGENCY_LOCKDOWN active")
    return {
        "squad": body.squad or "OMEGA",
        "agent": "ALTRON-OMEGA",
        "persona": body.persona or "beast",
        "reply": f"ALTRON-26 runner acknowledged: {body.command}",
    }


@app.post("/automation/run")
def run_automation(
    body: AutomationRunRequest,
    x_altron_token: str = Header(default=""),
    x_altron_signature: str = Header(default=""),
):
    _verify_auth(x_altron_token, x_altron_signature, f"{body.rule_id}:{body.trigger}")
    if STATE["lockdown"]:
        raise HTTPException(423, "EMERGENCY_LOCKDOWN active")
    entry = {
        "rule_id": body.rule_id,
        "name": body.name,
        "trigger": body.trigger,
        "status": "executed",
        "time": int(time.time()),
    }
    STATE["auto_runs"] = (STATE["auto_runs"] + [entry])[-50:]
    return {"ok": True, **entry}


@app.post("/mcp/call")
def mcp_call(
    body: McpCallRequest,
    x_altron_token: str = Header(default=""),
    x_altron_signature: str = Header(default=""),
):
    _verify_auth(x_altron_token, x_altron_signature, f"{body.connector}:{body.tool}")
    if STATE["lockdown"]:
        raise HTTPException(423, "EMERGENCY_LOCKDOWN active")
    if not body.approved:
        raise HTTPException(403, "Explicit owner approval required for MCP call")
    return {
        "ok": True,
        "connector": body.connector,
        "tool": body.tool,
        "mode": "cloud-bridge-ready",
    }
