"""Server-side multi-AI and ElevenLabs TTS router. Keys come only from env vars."""
import json
import os
import re
from pathlib import Path

import httpx
from google import genai
from google.genai import errors, types

CONFIG = json.loads((Path(__file__).parent / "providers.json").read_text(encoding="utf-8"))
PROVIDERS = CONFIG["providers"]
TTS_PROVIDERS = CONFIG.get("tts", {})
CODE = re.compile(CONFIG["codeKeywords"], re.I)


def key_for(pid):
    if pid in PROVIDERS:
        return os.getenv(PROVIDERS[pid]["keyName"], "")
    if pid in TTS_PROVIDERS:
        return os.getenv(TTS_PROVIDERS[pid]["keyName"], "")
    return ""


def model_for(pid):
    return os.getenv(PROVIDERS[pid]["modelEnv"]) or PROVIDERS[pid]["model"]


def configured():
    return [PROVIDERS[p]["name"] for p in PROVIDERS if key_for(p)]


def tts_configured():
    return [TTS_PROVIDERS[p]["name"] for p in TTS_PROVIDERS if key_for(p)]


def task_kind(command, squad, mode=None):
    if mode in CONFIG["chains"]:
        return mode
    return "code" if squad in CONFIG["codeSquads"] or CODE.search(command) else "fast"


def _post(url, headers, body, timeout=90.0):
    with httpx.Client(timeout=timeout, follow_redirects=False) as client:
        response = client.post(url, headers={"Content-Type": "application/json", **headers}, json=body)
        response.raise_for_status()
        return response.json()


def call(pid, system, turns, command):
    """turns is a list of (user, assistant) pairs."""
    key, model = key_for(pid), model_for(pid)
    if not key:
        raise ValueError(f"{PROVIDERS[pid]['keyName']} not configured")
    chat = [{"role": role, "content": text}
            for user, reply in turns for role, text in (("user", user), ("assistant", reply))]
    chat.append({"role": "user", "content": command})
    if pid == "gemini":
        client = genai.Client(api_key=key, http_options=types.HttpOptions(timeout=90000))
        contents = [types.Content(role="model" if m["role"] == "assistant" else "user",
                                  parts=[types.Part(text=m["content"])]) for m in chat]
        response = client.models.generate_content(
            model=model, contents=contents,
            config=types.GenerateContentConfig(system_instruction=system))
        return response.text or ""
    if pid == "anthropic":
        data = _post("https://api.anthropic.com/v1/messages",
                     {"x-api-key": key, "anthropic-version": "2023-06-01"},
                     {"model": model, "max_tokens": 16000, "system": system, "messages": chat})
        if data.get("stop_reason") == "refusal":
            return "Claude declined this request."
        return "".join(b["text"] for b in data.get("content", []) if b.get("type") == "text")
    url = {"openai": "https://api.openai.com/v1/chat/completions",
           "deepseek": "https://api.deepseek.com/chat/completions"}[pid]
    data = _post(url, {"Authorization": "Bearer " + key},
                 {"model": model, "messages": [{"role": "system", "content": system}, *chat]})
    return data["choices"][0]["message"]["content"] or ""


def synthesize_elevenlabs(text, voice_id=None):
    """Synthesize speech bytes via ElevenLabs when ELEVENLABS_API_KEY is configured."""
    cfg = TTS_PROVIDERS.get("elevenlabs", {})
    key = key_for("elevenlabs")
    if not key:
        return None, "ELEVENLABS_API_KEY not set on server"
    vid = (voice_id or os.getenv(cfg.get("voiceEnv", "ELEVENLABS_VOICE_ID"), "")
           or cfg.get("defaultVoiceId", "21m00Tcm4TlvDq8ikWAM"))
    url = f"https://api.elevenlabs.io/v1/text-to-speech/{vid}"
    payload = {
        "text": text[:3500],
        "model_id": cfg.get("model", "eleven_multilingual_v2"),
        "voice_settings": {"stability": 0.45, "similarity_boost": 0.78},
    }
    try:
        with httpx.Client(timeout=45.0, follow_redirects=False) as client:
            res = client.post(
                url,
                headers={"xi-api-key": key, "Accept": "audio/mpeg", "Content-Type": "application/json"},
                json=payload,
            )
            res.raise_for_status()
            return res.content, None
    except Exception as err:
        return None, reason(err)


def reason(err):
    """Short description that never includes the key or the request."""
    code = None
    if isinstance(err, httpx.HTTPStatusError):
        code = err.response.status_code
    elif isinstance(err, errors.APIError):
        code = err.code
    if code in (401, 403):
        return "invalid key or no access"
    if code == 402:
        return "no credit left"
    if code == 429:
        return "quota or rate limit reached"
    if code == 404:
        return "model not found"
    return f"error {code}" if code else type(err).__name__


def ask(kind, system, turns, command):
    """Try each configured provider in order. Returns (name, reply, failures)."""
    failures = []
    for pid in CONFIG["chains"][kind]:
        if not key_for(pid):
            continue
        try:
            reply = call(pid, system, turns, command)
            if reply:
                return PROVIDERS[pid]["name"], reply, failures
            failures.append(PROVIDERS[pid]["name"] + ": empty reply")
        except Exception as err:  # any failure moves on to the next provider
            failures.append(f"{PROVIDERS[pid]['name']}: {reason(err)}")
    return None, "", failures
