// Command pipeline: route, try phone keys or cloud executor, handle dual personas, queue offline
import { api, ApiError, canCloud, cloudUrl } from "./api";
import { pack, unpack } from "./crypto";
import { keyTails } from "./keys";
import { askDirect, describe, getMode, PROVIDERS, taskKind } from "./providers";
import { BLOCKED, route } from "./router";
import { dbAll, dbDel, dbPut, log, store, trim, uid } from "./storage";
import type { LocalResult, Persona, Route, RunResult, TabId } from "./types";
import { $, card, message, toast } from "./ui";
import { addNote } from "./vault";
import { speak } from "./voice";

export interface Hooks {
  showTab(id: TabId): void;
  setLock(value: boolean, emergency?: boolean): Promise<void>;
  setOrb(state: "idle" | "listening" | "thinking" | "locked", detail?: string): void;
}
let hooks: Hooks;
export const initCommands = (h: Hooks) => { hooks = h; };

export const getPersona = (): Persona => store.get<Persona>("persona", "friendly_beast");

const NOTE = /^(?:note|save note|remember|yaad rakh)\s*[:\-]?\s+([\s\S]+)/i;
const isLocal = (c: string) => NOTE.test(c) || /^(help|commands|show notes|list notes|status|lock|lockdown|time|date)$/i.test(c);

async function localRun(command: string, r: Route): Promise<LocalResult> {
  const t = command.toLowerCase();
  const note = command.match(NOTE);
  if (note) {
    await addNote(note[1]);
    return { reply: "Saved to Vault.", done: true };
  }
  if (/^(help|commands)$/.test(t)) {
    return {
      reply: "Offline commands:\nnote: <text>\nshow notes\ntime\nstatus\nlockdown\nAI queries queue automatically in IndexedDB.",
      done: true,
    };
  }
  if (/^(show|list) notes$/.test(t)) {
    hooks.showTab("vault");
    return { reply: "Vault opened.", done: true };
  }
  if (/^(time|date|what time is it)\??$/.test(t)) {
    return { reply: new Date().toLocaleString(), done: true };
  }
  if (t === "status") {
    return {
      reply: `Network: ${navigator.onLine ? "online" : "offline"}\nCloud: ${cloudUrl() ? "set" : "not set"}\nPersona: ${getPersona()}\nQueued: ${(await dbAll("outbox")).length}`,
      done: true,
    };
  }
  if (/^(lock|lockdown)$/.test(t)) {
    await hooks.setLock(true, true);
    return { reply: "Emergency Lockdown activated.", done: true };
  }
  return { reply: `Offline: routed to ${r.squad} / ${r.agent}. Queued for cloud or phone API keys.`, done: false };
}

async function saveHistory(command: string, reply: string, r: Route): Promise<void> {
  await dbPut("history", {
    id: uid(),
    time: Date.now(),
    squad: r.squad,
    agent: r.agent,
    ...await pack(JSON.stringify({ command, reply })),
  });
  await trim("history", 200);
}

async function recentTurns(): Promise<{ command: string; reply: string }[]> {
  const turns: { command: string; reply: string }[] = [];
  for (const h of (await dbAll("history")).slice(-6)) {
    const raw = await unpack(h);
    if (raw) {
      const x = JSON.parse(raw);
      turns.push({ command: x.command.slice(0, 4000), reply: x.reply.slice(0, 8000) });
    }
  }
  return turns;
}

function systemFor(r: Route, persona: Persona): string {
  const modePrompt =
    persona === "ethical_hacking"
      ? "Mode: Ethical Hacking & Security AI (defensive tutor, threat modeling, OWASP checklist, sandboxed lab review only)."
      : "Mode: Friendly Beast Mode (warm, natural F.R.I.D.A.Y./Maya style in English/Hindi/Hinglish).";
  return (
    `You are ALTRON-26, acting as the '${r.agent}' agent of the ${r.squad} squad. ${modePrompt} ` +
    "Reply briefly in the user's language. You cannot directly run local device commands, so never claim that you did. " +
    "For security topics, help only with defensive work and authorized sandboxed labs."
  );
}

interface Answer { source: string; reply: string; route: Route; blocked?: boolean }

async function askAI(
  command: string,
  r: Route,
  override: string,
  persona: Persona,
): Promise<{ answer?: Answer; note: string }> {
  if (getMode() === "offline") return { note: "Offline/Local mode." };
  if (!navigator.onLine) return { note: "No internet." };
  const notes: string[] = [];
  const history = await recentTurns();
  const baseKind = taskKind(command, r.squad);
  const kind = persona === "ethical_hacking" && getMode() === "auto" ? "code" : baseKind;
  const direct = await askDirect(kind, { system: systemFor(r, persona), history, command });
  if (direct?.failures.length) notes.push("Failed: " + describe(direct.failures) + ".");
  if (direct?.id) {
    return {
      answer: { source: PROVIDERS[direct.id].name, reply: direct.reply, route: r },
      note: notes.join(" "),
    };
  }
  if (canCloud()) {
    try {
      const res = await api<RunResult>(
        "/run",
        { command, squad: override || null, mode: kind, persona, history },
        180000,
      );
      if (res.failures?.length) notes.push("Server failed: " + res.failures.join("; ") + ".");
      if (!res.failed) {
        return {
          answer: {
            source: res.provider ? "Cloud · " + res.provider : "Cloud",
            reply: res.reply,
            route: res,
            blocked: res.blocked,
          },
          note: notes.join(" "),
        };
      }
    } catch (e) {
      notes.push("Cloud: " + (e instanceof ApiError ? e.message : "server unreachable") + ".");
    }
  }
  if (!direct && !cloudUrl()) notes.push("Local/IndexedDB mode active (optional keys can be added in SETTINGS).");
  return { note: notes.join(" ") };
}

export async function runCommand(raw: string): Promise<void> {
  const command = raw.trim().slice(0, 4000);
  if (!command) return toast("Type a command first");
  if (store.get("locked", false)) return toast("Lockdown active. Use GUARD to unlock.");
  const persona = getPersona();
  const override = $<HTMLSelectElement>("squad").value;
  let r = route(command, override);
  $("squadBadge").textContent = r.squad + " · " + r.agent;
  hooks.setOrb("thinking", `${r.squad} / ${r.agent} processing…`);
  const view = card($("feed"), `You → ${r.squad} / ${r.agent}`, command + "\n\n…");
  const finish = (source: string, reply: string, spoken = reply) => {
    view.firstChild!.textContent = `${source} · ${r.squad} / ${r.agent}`;
    view.lastChild!.textContent = command + "\n\n" + reply;
    view.scrollIntoView({ block: "end" });
    hooks.setOrb(store.get("locked", false) ? "locked" : "idle", `${r.squad} · ${r.agent}`);
    if (store.get("tts", false) && !store.get("locked", false)) void speak(spoken);
  };
  try {
    if (BLOCKED.test(command)) {
      finish("GUARD", "Guard firewall blocked this destructive command.");
      return void log("Blocked a destructive command");
    }
    let why = "";
    if (!isLocal(command)) {
      const { answer, note } = await askAI(command, r, override, persona);
      if (store.get("locked", false)) {
        return finish("LOCKED", "Reply discarded: EMERGENCY_LOCKDOWN activated.");
      }
      if (answer) {
        r = { squad: answer.route.squad, agent: answer.route.agent };
        finish(answer.source, note ? answer.reply + "\n\n⚠ " + note : answer.reply, answer.reply);
        if (!answer.blocked) await saveHistory(command, answer.reply, r);
        return void log(answer.source + ": " + r.squad + "/" + r.agent);
      }
      why = note;
      if (why) toast("Using offline fallback");
    }
    const out = await localRun(command, r);
    let reply = out.reply;
    if (!out.done) {
      await dbPut("outbox", { id: uid(), time: Date.now(), squad: override, persona, ...await pack(command) });
      reply += "\nQueued in IndexedDB; it will sync when an AI provider is available.";
    }
    finish("OFFLINE", why ? "⚠ " + why + "\n" + reply : reply);
    if (!isLocal(command)) await saveHistory(command, reply, r);
    void log("Offline: " + r.squad + "/" + r.agent + (why ? " (" + why + ")" : ""));
  } catch (e) {
    finish("ERROR", message(e));
  }
}

let flushing = false;
let retryAfter = 0;

export async function flushOutbox(manual = false): Promise<number> {
  if (flushing || getMode() === "offline" || !navigator.onLine || store.get("locked", false)) return 0;
  if (!manual && Date.now() < retryAfter) return 0;
  if (!canCloud() && !Object.keys(await keyTails()).length) return 0;
  flushing = true;
  let sent = 0;
  try {
    for (const item of await dbAll("outbox")) {
      if (store.get("locked", false)) break;
      const command = await unpack(item);
      if (!command) continue;
      const r = route(command, item.squad);
      const { answer, note } = await askAI(command, r, item.squad, item.persona ?? getPersona());
      if (!answer) {
        retryAfter = Date.now() + 600000;
        void log("Sync paused: " + note);
        break;
      }
      if (answer.blocked) break;
      await dbDel("outbox", item.id);
      card($("feed"), `SYNCED · ${answer.source} · ${answer.route.squad} / ${answer.route.agent}`, command + "\n\n" + answer.reply);
      await saveHistory(command, answer.reply, answer.route);
      sent++;
    }
  } catch (e) {
    void log("Sync paused: " + message(e));
  } finally {
    flushing = false;
  }
  return sent;
}
