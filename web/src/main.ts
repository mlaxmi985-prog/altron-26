// Wires the 3 Modules (CORE/VOICE/HUD, CONTROL/VAULT/SETTINGS, GUARD/AGENTS/LOGS)
import { api, canCloud, cloudUrl } from "./api";
import { flushOutbox, getPersona, initCommands, runCommand } from "./commands";
import { forgetKey, newSalt, pinHash, requireSecure, useKey } from "./crypto";
import { keyFor, keyTails, removeKey, saveKey } from "./keys";
import { ALL_VAULT_IDS, callProvider, defaultModelFor, getMode, modelFor, PROVIDER_IDS, vaultMeta } from "./providers";
import { AGENT_COUNT, OMEGA, SQUAD_INFO, SQUADS } from "./router";
import { dbAll, dbClear, log, store, STORES } from "./storage";
import type { LogLine, Persona, TabId } from "./types";
import { $, card, confirmTap, input, message, on, safe, toast, withBusy } from "./ui";
import { addNote, backupJson, importBackup, renderNotes, syncVault } from "./vault";
import { listen, stopSpeaking, voiceSupport } from "./voice";

let hasKeys = false;
let currentTab: TabId = "core";
let selectedSquadFilter = "ALL";

function setOrb(state: "idle" | "listening" | "thinking" | "locked", detail?: string): void {
  const btn = $("orbBtn");
  btn.classList.remove("pulse", "listening", "thinking");
  if (state === "listening") btn.classList.add("listening");
  else if (state === "thinking") btn.classList.add("thinking");
  else if (state === "idle") btn.classList.add("pulse");
  $("orbTitle").textContent =
    state === "locked"
      ? "EMERGENCY LOCKDOWN"
      : state === "listening"
        ? "Listening for voice…"
        : state === "thinking"
          ? "Routing across 37 agents…"
          : "ALTRON-OMEGA · Ready";
  if (detail) $("orbSub").textContent = detail;
}

// ---------- Voice & Orb ----------
window.onVoiceResult = (text) => {
  showTab("core");
  safe(() => runCommand(text));
};
window.onVoiceError = (msg) => {
  $("mic").textContent = "Speak a command";
  setOrb(store.get("locked", false) ? "locked" : "idle");
  toast(msg);
};
window.onVoiceState = (state) => {
  const listening = state === "listening";
  $("mic").textContent = listening ? "Listening…" : "Speak a command";
  setOrb(listening ? "listening" : store.get("locked", false) ? "locked" : "idle");
};
window.onExportDone = (msg) => toast(msg);

on("orbBtn", () => {
  if (store.get("locked", false)) {
    showTab("guard");
    return toast("Locked: unlock in GUARD");
  }
  listen();
});
on("mic", listen);
on("ttsBtn", () => {
  store.set("tts", !store.get("tts", false));
  paint();
  toast("Voice reply " + (store.get("tts", false) ? "on" : "off"));
});
on("elevenBtn", () => {
  store.set("elevenlabs", !store.get("elevenlabs", true));
  paint();
  toast("ElevenLabs TTS " + (store.get("elevenlabs", true) ? "preferred" : "fallback only"));
});
on("stopTts", () => {
  stopSpeaking();
  toast("Audio stopped");
});

document.querySelectorAll<HTMLElement>("[data-preset]").forEach((b) =>
  on(b, () => {
    input("cmd").value = b.dataset.preset ?? "";
    showTab("core");
    input("cmd").focus();
  }),
);

// ---------- Dual Personas ----------
function setPersona(p: Persona): void {
  store.set("persona", p);
  paint();
  toast(p === "ethical_hacking" ? "Ethical Hacking AI Mode active" : "Friendly Beast Mode active");
}
on("modeBeast", () => setPersona("friendly_beast"));
on("modeHack", () => setPersona("ethical_hacking"));

// ---------- Owner PIN, HMAC & Lockdown ----------
let verified = false;
type Pin = { salt: string; hash: string };
const savedPin = () => store.get<Pin | null>("pin", null);

function isOwner(): boolean {
  if (!savedPin() || verified) return true;
  toast("Verify your Owner PIN in CONTROL first");
  return false;
}

on("pinBtn", async (el) => {
  await withBusy(el as HTMLButtonElement, "Checking…", async () => {
    const pin = input("pin").value;
    const saved = savedPin();
    if (pin.length < 4) return toast("PIN needs 4+ characters");
    requireSecure();
    if (!saved) {
      const salt = newSalt();
      store.set("pin", { salt, hash: await pinHash(pin, salt) });
      verified = true;
      toast("Owner PIN set");
    } else {
      verified = (await pinHash(pin, saved.salt)) === saved.hash;
      toast(verified ? "Owner verified" : "Wrong PIN");
    }
    input("pin").value = "";
    paint();
  });
});

async function refreshHmacStatus(): Promise<void> {
  try {
    const secret = await keyFor("hmac-secret");
    const msg = secret
      ? `Optional HMAC-SHA256 key stored locally (••••${secret.slice(-4)}).`
      : "Optional HMAC secret not set (only needed for signed backend /execute, /mcp/call, or /unlock).";
    $("hmacStatus").textContent = msg;
    $("settingsHmacState").textContent = msg;
  } catch {
    $("hmacStatus").textContent = "HMAC status using local fallback.";
    $("settingsHmacState").textContent = "HMAC status using local fallback.";
  }
}

async function saveHmacFrom(inputId: string): Promise<void> {
  const val = input(inputId).value.trim();
  if (!val) {
    toast("No HMAC secret entered (optional)");
    return;
  }
  if (val.length < 8) return toast("HMAC secret needs 8+ characters");
  const res = await saveKey("hmac-secret", val);
  input(inputId).value = "";
  await refreshHmacStatus();
  toast(res.persisted ? "HMAC secret encrypted in IndexedDB" : "HMAC secret stored for this session");
}

on("saveHmacBtn", async (el) => {
  if (!isOwner()) return;
  await withBusy(el as HTMLButtonElement, "Saving…", () => saveHmacFrom("hmacSecret"));
});

on("saveSettingsHmac", async (el) => {
  if (!isOwner()) return;
  await withBusy(el as HTMLButtonElement, "Saving…", () => saveHmacFrom("settingsHmac"));
});

on("clearHmacBtn", async (el) => {
  if (!isOwner()) return;
  await withBusy(el as HTMLButtonElement, "Revoking…", async () => {
    await removeKey("hmac-secret");
    await refreshHmacStatus();
    toast("HMAC secret cleared");
  });
});

on("clearSettingsHmac", async (el) => {
  if (!isOwner()) return;
  await withBusy(el as HTMLButtonElement, "Revoking…", async () => {
    await removeKey("hmac-secret");
    await refreshHmacStatus();
    toast("HMAC secret cleared");
  });
});

async function setLock(value: boolean, emergency = false): Promise<void> {
  store.set("locked", value);
  if (emergency) store.set("emergency", true);
  if (!value) store.set("emergency", false);
  if (value) {
    verified = false;
    stopSpeaking();
  }
  paint();
  let note = "";
  if (cloudUrl() && navigator.onLine) {
    try {
      if (emergency && value) {
        await api("/emergency-lockdown", {}, 15000);
      } else if (!value && (await keyFor("hmac-secret"))) {
        await api("/unlock", {}, 15000, true);
      } else {
        await api("/lockdown", { locked: value }, 15000, !value);
      }
    } catch (e) {
      note = " (" + message(e) + ")";
    }
  }
  toast((emergency && value ? "EMERGENCY LOCKDOWN ON" : value ? "Firewall Locked" : "Control unlocked") + note);
  void log(emergency && value ? "EMERGENCY_LOCKDOWN ON" : value ? "Lockdown ON" : "Lockdown OFF");
}

on("emergencyBtn", async (el) => {
  await withBusy(el as HTMLButtonElement, "Halting…", () => setLock(true, true));
});
on("lockBtn", async (el) => {
  await withBusy(el as HTMLButtonElement, "Locking…", () => setLock(true, false));
});
on("unlockBtn", async (el) => {
  if (!isOwner()) return;
  await withBusy(el as HTMLButtonElement, "Unlocking…", () => setLock(false, false));
});

on("testExecBtn", async (el) => {
  if (!isOwner()) return;
  if (!canCloud()) return toast("Save Cloud URL & Token in SETTINGS first");
  await withBusy(el as HTMLButtonElement, "Signing…", async () => {
    const res = await api<{ status: string; result?: { ok: boolean; issues: string[] } }>(
      "/execute",
      { action: "ci_diagnose", payload: {} },
      25000,
      true,
    );
    toast(res.result?.ok ? "Signed CI check passed" : "Signed check: " + (res.result?.issues.join(", ") || res.status));
  });
});

on("loadMcpBtn", async (el) => {
  if (!isOwner()) return;
  if (!canCloud()) return toast("Cloud URL not configured");
  await withBusy(el as HTMLButtonElement, "Loading…", async () => {
    const data = await api<{
      connectors: { id: string; name: string; scope: string; requires_approval: boolean; configured: boolean; description: string }[];
    }>("/mcp/connectors", undefined, 20000);
    const root = $("mcpList");
    root.textContent = "";
    for (const c of data.connectors) {
      const box = card(
        root,
        `${c.name} · scope: ${c.scope} · ${c.configured ? "LIVE" : "FALLBACK"}`,
        c.description + (c.requires_approval ? " (Requires HMAC approval gate)" : ""),
      );
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = `Test ${c.id} Bridge`;
      btn.style.marginTop = "8px";
      on(btn, () =>
        withBusy(btn, "Calling…", async () => {
          const out = await api<{ status: string; message?: string; approval_id?: string }>(
            "/mcp/call",
            { connector: c.id, tool: "ping", arguments: {} },
            20000,
            true,
          );
          if (out.status === "approval_required" && out.approval_id) {
            toast(`Approval gate triggered (${out.approval_id})`);
            const approved = await api<{ approved: boolean }>(
              "/approvals/approve",
              { approval_id: out.approval_id, approve: true },
              15000,
              true,
            );
            if (approved.approved) {
              const rerun = await api<{ status: string; message?: string }>(
                "/mcp/call",
                { connector: c.id, tool: "ping", arguments: {}, approval_id: out.approval_id },
                20000,
                true,
              );
              toast(rerun.message || rerun.status);
            }
          } else {
            toast(out.message || out.status);
          }
        }),
      );
      box.append(btn);
    }
  });
});

document.querySelectorAll<HTMLElement>("[data-job]").forEach((b) =>
  on(b, async () => {
    if (!isOwner()) return;
    if (store.get("locked", false)) return toast("System is locked");
    if (!canCloud()) return toast("Cloud is not available");
    await withBusy(b as HTMLButtonElement, "Running…", async () => {
      await api("/automation/" + b.dataset.job, {}, 30000);
      toast("Ran " + b.dataset.job);
    });
  }),
);

on("syncBtn", async (el) => {
  if (!isOwner()) return;
  await withBusy(el as HTMLButtonElement, "Flushing…", async () => {
    toast("Sent " + (await flushOutbox(true)) + " queued command(s)");
  });
});

on("bgBtn", () => {
  if (!isOwner()) return;
  if (!window.Android) return toast("Available only in the APK");
  const enabled = !store.get("background", false);
  if (enabled && !cloudUrl().startsWith("https://")) return toast("Save an https API URL first");
  window.Android.setBackground(enabled, cloudUrl());
  store.set("background", enabled);
  paint();
  toast(enabled ? "Server check runs about every 15 minutes" : "Background check off");
});

// ---------- Vault ----------
on("passBtn", async (el) => {
  await withBusy(el as HTMLButtonElement, "Unlocking…", async () => {
    if (input("pass").value.length < 6) return toast("Use 6+ characters");
    try {
      await useKey(input("pass").value);
    } catch (e) {
      return toast(e instanceof DOMException && e.name === "OperationError" ? "Wrong passphrase" : message(e));
    }
    input("pass").value = "";
    await renderNotes();
    toast("Encryption unlocked");
    safe(() => flushOutbox(true));
  });
});

on("saveNote", async (el) => {
  const box = $<HTMLTextAreaElement>("note");
  const text = box.value.trim();
  if (!text) return toast("Note is empty");
  if (store.get("locked", false)) return toast("System is locked");
  await withBusy(el as HTMLButtonElement, "Saving…", async () => {
    await addNote(text);
    box.value = "";
    toast("Note saved");
  });
});

input("search").addEventListener("input", () => safe(renderNotes));

on("exportBtn", async () => {
  if (!isOwner()) return;
  const json = await backupJson();
  if (window.Android) return window.Android.saveFile("altron-26-vault.json", json);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  a.download = "altron-26-vault.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast("Export started");
});

on("importBtn", () => {
  if (isOwner()) input("file").click();
});
input("file").addEventListener("change", () =>
  safe(async () => {
    const file = input("file").files?.[0];
    if (!file) return;
    try {
      toast("Imported " + (await importBackup(await file.text())) + " note(s)");
    } finally {
      input("file").value = "";
    }
  }),
);

on("cloudSync", async (el) => {
  if (!isOwner()) return;
  await withBusy(el as HTMLButtonElement, "Syncing…", async () => {
    toast("Synced " + (await syncVault()) + " note(s)");
  });
});

// ---------- Settings & Provider Vault (non-blocking Save / Test / Revoke) ----------
function saveCloud(): boolean {
  const url = input("url").value.trim().replace(/\/+$/, "");
  if (url && !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(url)) {
    toast("URL must start with https://");
    return false;
  }
  store.set("url", url);
  store.set("token", input("token").value.trim());
  paint();
  return true;
}

on("saveUrl", (el) => {
  if (!isOwner()) return;
  if (saveCloud()) {
    $("cloudState").textContent = cloudUrl()
      ? `Saved ${cloudUrl()} (target repo: altron-26)`
      : "Cloud URL cleared; using phone-only keys & offline IndexedDB.";
    toast("Settings saved");
    safe(() => flushOutbox(true));
  }
  void el;
});

on("ping", async (el) => {
  if (!isOwner() || !saveCloud()) return;
  if (!cloudUrl()) return toast("Enter the API URL first");
  await withBusy(el as HTMLButtonElement, "Testing…", async () => {
    const start = performance.now();
    try {
      const s = await api<{ ai: boolean; database: boolean; hmac_configured: boolean; tts: string[] }>(
        "/status",
        undefined,
        60000,
      );
      const ms = Math.round(performance.now() - start);
      store.set("latency", ms);
      $("cloudState").textContent =
        `Connected (${ms} ms) · AI keys: ${s.ai ? "ready" : "missing"} · HMAC: ${s.hmac_configured ? "on" : "off"} · DB: ${s.database ? "on" : "off"}`;
      toast(`Connected (${ms} ms)`);
    } catch (e) {
      $("cloudState").textContent = "Connection error: " + message(e);
      toast("Failed: " + message(e));
    }
  });
});

on("theme", () => {
  store.set("minimal", !store.get("minimal", false));
  paint();
  toast("Theme toggled");
});

function clearScreen(): void {
  $("feed").textContent = "";
  $("cloudLogs").textContent = "No cloud logs loaded yet.";
}

on("clearCache", async (el) => {
  if (!isOwner() || !confirmTap(el)) return;
  for (const s of ["history", "outbox", "logs"] as const) await dbClear(s);
  clearScreen();
  store.set("latency", null);
  toast("Cache cleared (Vault kept)");
});

on("reset", async (el) => {
  if (!confirmTap(el)) return;
  window.Android?.setBackground(false, "");
  for (const s of STORES) await dbClear(s);
  store.clear();
  forgetKey();
  verified = false;
  input("url").value = input("token").value = "";
  clearScreen();
  paint();
  await renderNotes();
  await refreshHmacStatus();
  $("providerList").textContent = "";
  buildProviders();
  await paintKeys();
  toast("App reset complete");
});

function buildProviders(): void {
  for (const id of ALL_VAULT_IDS) {
    const info = vaultMeta(id);
    const box = document.createElement("div");
    box.className = "card";

    const title = document.createElement("small");
    title.id = "state-" + id;

    const keyLbl = document.createElement("label");
    keyLbl.className = "field-label";
    keyLbl.htmlFor = "key-" + id;
    keyLbl.textContent = info.keyName;

    const key = document.createElement("input");
    key.type = "password";
    key.id = "key-" + id;
    key.placeholder = `Enter ${info.keyName}`;
    key.autocomplete = "off";
    key.setAttribute("autocorrect", "off");
    key.setAttribute("spellcheck", "false");

    const modelLbl = document.createElement("label");
    modelLbl.className = "field-label";
    modelLbl.htmlFor = "model-" + id;
    modelLbl.textContent = id === "elevenlabs" ? "Voice ID" : "Model ID";

    const model = document.createElement("input");
    model.id = "model-" + id;
    model.value = modelFor(id);
    model.autocomplete = "off";

    const stateMsg = document.createElement("small");
    stateMsg.id = "msg-" + id;
    stateMsg.style.marginTop = "6px";

    const row = document.createElement("div");
    row.className = "row";

    const makeBtn = (label: string, cls: string, fn: (b: HTMLButtonElement) => Promise<void>) => {
      const b = document.createElement("button");
      b.type = "button";
      if (cls) b.className = cls;
      b.textContent = label;
      b.dataset.act = label.toLowerCase() + "-" + id;
      on(b, () => fn(b));
      row.append(b);
      return b;
    };

    makeBtn("Save", "main", (b) =>
      withBusy(b, "Saving…", async () => {
        if (!isOwner()) return;
        const value = key.value.trim();
        const m = model.value.trim();
        if (value && /\s/.test(value)) {
          stateMsg.textContent = "Error: API keys cannot contain whitespace.";
          return toast("A key cannot contain spaces");
        }
        const defModel = defaultModelFor(id);
        store.set("model." + id, m === defModel ? "" : m);
        let msg = "Model/Voice preference saved.";
        if (value) {
          const saved = await saveKey(id, value);
          msg = saved.persisted
            ? "Saved securely in device IndexedDB."
            : "Saved in memory for this session (APK/HTTPS needed for persistent IndexedDB encryption).";
        }
        key.value = "";
        model.value = modelFor(id);
        await paintKeys();
        stateMsg.textContent = msg;
        toast(info.name + " saved");
        safe(() => flushOutbox(true));
      }),
    );

    makeBtn("Test", "", (b) =>
      withBusy(b, "Testing…", async () => {
        if (!isOwner()) return;
        const value = await keyFor(id);
        if (!value) {
          stateMsg.textContent = "Save a key first before testing.";
          return toast("Save a key first");
        }
        if (getMode() === "offline" || !navigator.onLine) {
          stateMsg.textContent = "Offline mode: switch online to test.";
          return toast("Offline: cannot test");
        }
        const out = await callProvider(id, value, {
          system: "Reply with OK.",
          history: [],
          command: id === "elevenlabs" ? "Altron voice check ready." : "OK?",
        });
        stateMsg.textContent = out.text ? `Verified OK (${info.name})` : `Failed: ${out.reason}`;
        toast(info.name + (out.text ? " verified" : " failed: " + out.reason));
      }),
    );

    makeBtn("Revoke", "danger", (b) =>
      withBusy(b, "Revoking…", async () => {
        if (!isOwner()) return;
        await removeKey(id);
        await paintKeys();
        stateMsg.textContent = "Key removed from device vault.";
        toast(info.name + " key revoked");
      }),
    );

    box.append(title, keyLbl, key, modelLbl, model, row, stateMsg);
    $("providerList").append(box);
  }
}

async function paintKeys(): Promise<void> {
  const tails = await keyTails();
  for (const id of ALL_VAULT_IDS) {
    $("state-" + id).textContent =
      vaultMeta(id).name + (id in tails ? ` · saved ••••${tails[id]}` : " · no key");
  }
  hasKeys = PROVIDER_IDS.some((id) => id in tails);
  paint();
}

// ---------- 37-Agent Roster View ----------
function renderAgents(): void {
  const filters = $("squadFilters");
  if (!filters.childElementCount) {
    for (const sq of ["ALL", OMEGA.squad, ...Object.keys(SQUADS)]) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = sq;
      b.className = sq === selectedSquadFilter ? "main" : "";
      on(b, () => {
        selectedSquadFilter = sq;
        filters.querySelectorAll("button").forEach((x) => x.classList.toggle("main", x.textContent === sq));
        renderAgents();
      });
      filters.append(b);
    }
  }
  const roster = $("agentRoster");
  roster.textContent = "";
  const locked = store.get("locked", false);
  const statusLabel = locked ? "LOCKED" : "STANDBY";

  if (selectedSquadFilter === "ALL" || selectedSquadFilter === OMEGA.squad) {
    const omegaCard = card(
      roster,
      `37th Meta-Agent · ${OMEGA.squad} (${locked ? "LOCKED" : "ACTIVE"})`,
      `${OMEGA.agent} — Master Orchestrator for routing, fallback, and audit logging across 7 squads.`,
    );
    if (!locked) omegaCard.style.borderColor = "var(--accent)";
  }

  for (const [squadName, agents] of Object.entries(SQUADS)) {
    if (selectedSquadFilter !== "ALL" && selectedSquadFilter !== squadName) continue;
    const h = document.createElement("h2");
    h.textContent = `${squadName} (${Object.keys(agents).length}) — ${SQUAD_INFO[squadName] ?? ""}`;
    roster.append(h);

    const grid = document.createElement("div");
    grid.className = "agent-grid";
    for (const [agentName, kw] of Object.entries(agents)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "agent-card" + (!locked ? "" : "");
      const title = document.createElement("strong");
      title.textContent = agentName;
      const meta = document.createElement("span");
      meta.textContent = `${statusLabel} · ${kw.split("|").slice(0, 3).join(", ")}`;
      btn.append(title, meta);
      on(btn, () => {
        $<HTMLSelectElement>("squad").value = squadName;
        $("squadBadge").textContent = `${squadName} · ${agentName}`;
        showTab("core");
        toast(`Selected ${squadName} / ${agentName}`);
      });
      grid.append(btn);
    }
    roster.append(grid);
  }
}

// ---------- HUD, Logs & Tabs ----------
function paint(): void {
  const locked = store.get("locked", false);
  const persona = getPersona();
  document.body.classList.toggle("minimal", store.get("minimal", false));
  document.body.classList.toggle("lockdown", locked);
  $("lockBanner").hidden = !locked;
  setOrb(locked ? "locked" : "idle");

  const online = getMode() !== "offline" && navigator.onLine;
  const label = locked ? "LOCKDOWN" : !online ? "OFFLINE" : hasKeys ? "AI KEYS" : canCloud() ? "CLOUD" : "LOCAL · IDB";
  const badge = $("netBadge");
  badge.textContent = label;
  badge.className = "badge " + (locked ? "bad" : label === "OFFLINE" ? "warn" : "ok");

  $("personaBadge").textContent = persona === "ethical_hacking" ? "ETHICAL HACK" : "FRIENDLY BEAST";
  $("modeBeast").setAttribute("aria-pressed", String(persona === "friendly_beast"));
  $("modeHack").setAttribute("aria-pressed", String(persona === "ethical_hacking"));

  $<HTMLSelectElement>("mode").value = getMode();
  $("ttsBtn").textContent = "Voice reply: " + (store.get("tts", false) ? "On" : "Off");
  $("elevenBtn").textContent = "ElevenLabs: " + (store.get("elevenlabs", true) ? "Auto" : "Off");
  $("bgBtn").textContent = "Background check: " + (store.get("background", false) ? "On" : "Off");
  $("pinBtn").textContent = !savedPin() ? "Set PIN" : verified ? "Verified" : "Verify";
  $("lockBtn").classList.toggle("on", locked);
  $("voiceInfo").textContent = voiceSupport();
}

function paintDevice(): void {
  if (!window.Android) return;
  try {
    const d = JSON.parse(window.Android.deviceInfo());
    $("device").textContent =
      `${d.model} · Android ${d.android}\nBattery: ${d.battery}%\nMicrophone permission: ${d.microphone ? "granted" : "not granted"}\nSpeech service: ${d.speech ? "available" : "missing"}\nBackground check: ${d.lastCheck}`;
  } catch (e) {
    $("device").textContent = message(e);
  }
}

async function paintHud(): Promise<void> {
  paintDevice();
  const tails = await keyTails();
  const saved = PROVIDER_IDS.filter((id) => id in tails).map((id) => vaultMeta(id).name);
  $("stats").textContent =
    `Repo Target: altron-26\nActive: ${$("squadBadge").textContent}\nPersona: ${getPersona()}\nNetwork: ${navigator.onLine ? "online" : "offline"}\nSystem: ${store.get("locked", false) ? "LOCKDOWN" : "ready"}\nLatency: ${store.get("latency", null) ?? "–"} ms\nQueued Outbox: ${(await dbAll("outbox")).length}\nAgents: ${AGENT_COUNT} (7 squads + OMEGA)\nAI Mode: ${getMode()}\nPhone Keys: ${saved.join(", ") || "none"}${"elevenlabs" in tails ? " + ElevenLabs" : ""}`;
  $("localLogs").textContent =
    (await dbAll("logs"))
      .slice(-25)
      .reverse()
      .map((l: LogLine) => new Date(l.time).toLocaleTimeString() + "  " + l.message)
      .join("\n") || "No local logs yet.";
}

let fetching = false;
async function fetchLogs(): Promise<void> {
  if (!canCloud()) {
    $("cloudLogs").textContent = "Cloud URL not configured or offline.";
    return;
  }
  if (fetching) return;
  fetching = true;
  try {
    const start = performance.now();
    const res = await api<{ logs: { time: string; level: string; message: string }[] }>("/logs?limit=40", undefined, 20000);
    store.set("latency", Math.round(performance.now() - start));
    $("cloudLogs").textContent =
      res.logs
        .reverse()
        .map((l) => `${new Date(l.time).toLocaleTimeString()} ${l.level}  ${l.message}`)
        .join("\n") || "No cloud logs yet.";
  } catch (e) {
    $("cloudLogs").textContent = message(e);
  } finally {
    fetching = false;
  }
}

on("diagBtn", async (el) => {
  if (!canCloud()) return toast("Connect backend URL in SETTINGS first");
  await withBusy(el as HTMLButtonElement, "Checking…", async () => {
    const r = await api<{ ok: boolean; checks: Record<string, boolean>; issues: string[] }>("/ci/diagnose", undefined, 20000);
    $("ciLogs").textContent =
      `CI Self-Check: ${r.ok ? "PASS" : "ISSUES FOUND"}\n` +
      Object.entries(r.checks)
        .map(([k, v]) => `• ${k}: ${v ? "OK" : "MISSING"}`)
        .join("\n") +
      (r.issues.length ? "\nIssues:\n" + r.issues.join("\n") : "");
  });
});

const refreshHud = async () => {
  await paintHud();
  if (currentTab === "logs") await fetchLogs();
  await paintHud();
};

function showTab(id: TabId): void {
  currentTab = id;
  let mod = "core";
  document.querySelectorAll<HTMLElement>('nav.tabs button[role="tab"]').forEach((b) => {
    const active = b.dataset.tab === id;
    b.setAttribute("aria-selected", String(active));
    if (active) {
      mod = b.dataset.mod ?? "core";
      b.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  });
  document.querySelectorAll<HTMLElement>(".mod-btn").forEach((m) => m.classList.toggle("on", m.dataset.mod === mod));
  document.querySelectorAll<HTMLElement>('main section[role="tabpanel"]').forEach((p) => {
    const active = p.id === "panel-" + id;
    p.hidden = !active;
    if (active) p.setAttribute("tabindex", "0");
    else p.removeAttribute("tabindex");
  });
  if (id === "hud" || id === "logs") safe(refreshHud);
  if (id === "vault") safe(renderNotes);
  if (id === "agents") renderAgents();
  if (id === "control") safe(refreshHmacStatus);
}

document.querySelectorAll<HTMLElement>('nav.tabs button[role="tab"]').forEach((b) =>
  on(b, () => showTab(b.dataset.tab as TabId)),
);
document.querySelectorAll<HTMLElement>(".mod-btn").forEach((m) =>
  on(m, () => {
    const first: Record<string, TabId> = { core: "core", control: "control", guard: "guard" };
    showTab(first[m.dataset.mod ?? "core"] ?? "core");
  }),
);

on("refresh", async (el) => {
  await withBusy(el as HTMLButtonElement, "Refreshing…", async () => {
    await refreshHud();
    toast("HUD refreshed");
  });
});

on("logsRefreshBtn", async (el) => {
  await withBusy(el as HTMLButtonElement, "Refreshing…", async () => {
    await fetchLogs();
    await paintHud();
    toast("Logs updated");
  });
});

$("mode").addEventListener("change", () =>
  safe(async () => {
    store.set("mode", $<HTMLSelectElement>("mode").value);
    paint();
    toast("Mode: " + $<HTMLSelectElement>("mode").selectedOptions[0].text);
    await flushOutbox(true);
  }),
);

async function send(): Promise<void> {
  const btn = $<HTMLButtonElement>("send");
  const v = input("cmd").value;
  if (!v.trim()) return toast("Type a command first");
  input("cmd").value = "";
  await withBusy(btn, "Sending…", () => runCommand(v));
}
on("send", send);
input("cmd").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.isComposing) safe(send);
});

// ---------- Boot ----------
initCommands({ showTab, setLock, setOrb });
const squadList = $<HTMLSelectElement>("squad");
[OMEGA.squad, ...Object.keys(SQUADS)].forEach((s) => squadList.add(new Option(s, s)));
input("url").value = cloudUrl();
input("token").value = store.get("token", "");
addEventListener("online", () => {
  paint();
  safe(() => flushOutbox(true));
});
addEventListener("offline", paint);
setInterval(() => {
  paint();
  safe(() => flushOutbox());
  if ((currentTab === "hud" || currentTab === "logs") && !document.hidden) safe(refreshHud);
}, 30000);
buildProviders();
renderAgents();
paint();

if (!$("feed").childElementCount) {
  const welcome = card(
    $("feed"),
    "ALTRON · Local / IndexedDB Ready",
    "All API keys and tokens are optional at startup. Offline commands, Vault notes, and 37-agent routing work immediately.",
  );
  const openSettings = document.createElement("button");
  openSettings.type = "button";
  openSettings.textContent = "Optional: Add Keys in SETTINGS";
  openSettings.style.marginTop = "8px";
  on(openSettings, () => showTab("settings"));
  welcome.append(openSettings);
}

safe(async () => {
  try { await paintKeys(); } catch { /* local fallback */ }
  try { await refreshHmacStatus(); } catch { /* local fallback */ }
  try { await flushOutbox(); } catch { /* local fallback */ }
});
