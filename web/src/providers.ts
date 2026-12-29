// Multi-AI & ElevenLabs router: picks a provider chain, calls each one, falls back on failure
import config from "../../providers.json";
import { keyFor } from "./keys";
import { store } from "./storage";

export type ProviderId = keyof typeof config.providers;
export type VaultProviderId = ProviderId | "elevenlabs";
export type Mode = "auto" | "code" | "fast" | "offline";
export const PROVIDERS = config.providers;
export const TTS_PROVIDERS = config.tts;
export const PROVIDER_IDS = Object.keys(config.providers) as ProviderId[];
export const ALL_VAULT_IDS: VaultProviderId[] = [...PROVIDER_IDS, "elevenlabs"];
export const getMode = () => store.get<Mode>("mode", "auto");

export const vaultMeta = (id: VaultProviderId) =>
  id === "elevenlabs" ? TTS_PROVIDERS.elevenlabs : PROVIDERS[id];

export const defaultModelFor = (id: VaultProviderId): string =>
  id === "elevenlabs" ? TTS_PROVIDERS.elevenlabs.defaultVoiceId : PROVIDERS[id].model;

export const modelFor = (id: VaultProviderId) =>
  store.get("model." + id, "") || defaultModelFor(id);

const CODE = new RegExp(config.codeKeywords, "i");
export function taskKind(command: string, squad: string): "code" | "fast" {
  const mode = getMode();
  if (mode === "code" || mode === "fast") return mode;
  return config.codeSquads.includes(squad) || CODE.test(command) ? "code" : "fast";
}

export interface Turn { command: string; reply: string }
export interface AiRequest { system: string; history: Turn[]; command: string }
export interface Failure { id: ProviderId; reason: string }
export interface AiResult { id: ProviderId | null; reply: string; failures: Failure[] }

interface Call { url: string; headers: Record<string, string>; body: unknown }
interface HttpReply { status: number; body: string }

function buildCall(id: ProviderId, key: string, q: AiRequest): Call {
  const model = modelFor(id);
  const chat = q.history
    .flatMap((t) => [
      { role: "user", content: t.command },
      { role: "assistant", content: t.reply },
    ])
    .concat({ role: "user", content: q.command });
  if (id === "anthropic") {
    return {
      url: "https://api.anthropic.com/v1/messages",
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: { model, max_tokens: 16000, system: q.system, messages: chat },
    };
  }
  if (id === "gemini") {
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      headers: { "x-goog-api-key": key },
      body: {
        systemInstruction: { parts: [{ text: q.system }] },
        contents: chat.map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
      },
    };
  }
  return {
    url: id === "openai" ? "https://api.openai.com/v1/chat/completions" : "https://api.deepseek.com/chat/completions",
    headers: { Authorization: "Bearer " + key },
    body: { model, messages: [{ role: "system", content: q.system }, ...chat] },
  };
}

function readText(id: ProviderId, data: any): string {
  if (id === "anthropic") {
    if (data.stop_reason === "refusal") return "Claude declined this request.";
    return (data.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
  }
  if (id === "gemini") {
    return (data.candidates?.[0]?.content?.parts ?? [])
      .filter((p: any) => !p.thought)
      .map((p: any) => p.text ?? "")
      .join("");
  }
  return data.choices?.[0]?.message?.content ?? "";
}

// ---------- Transport: native in the APK (no browser CORS limits), fetch elsewhere ----------
const TIMEOUT = 120000;
const waiting = new Map<string, (r: HttpReply) => void>();
window.onHttpResult = (json) => {
  const r = JSON.parse(json);
  waiting.get(r.id)?.({ status: r.status, body: r.body });
};
let counter = 0;

async function send(call: Call): Promise<HttpReply> {
  const headers = { "Content-Type": "application/json", ...call.headers };
  const body = JSON.stringify(call.body);
  if (window.Android) {
    const id = "r" + Date.now() + "-" + ++counter;
    return new Promise((resolve) => {
      const done = (r: HttpReply) => { clearTimeout(timer); waiting.delete(id); resolve(r); };
      const timer = setTimeout(() => done({ status: 0, body: "" }), TIMEOUT);
      waiting.set(id, done);
      window.Android!.httpPost(id, call.url, JSON.stringify(headers), body);
    });
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT);
  try {
    const res = await fetch(call.url, { method: "POST", headers, body, signal: ctl.signal });
    const ct = res.headers.get("content-type") ?? "";
    if (ct.startsWith("audio/")) {
      const buf = new Uint8Array(await res.arrayBuffer());
      let bin = "";
      buf.forEach((b) => { bin += String.fromCharCode(b); });
      return { status: res.status, body: btoa(bin) };
    }
    return { status: res.status, body: await res.text() };
  } catch {
    return { status: 0, body: "" };
  } finally {
    clearTimeout(timer);
  }
}

function reason(r: HttpReply): string {
  if (r.status === 0) return "unreachable or timed out";
  if (r.status === 401 || r.status === 403 || /API_KEY_INVALID|API key not valid/i.test(r.body)) {
    return "invalid key or no access";
  }
  if (r.status === 402) return "no credit left";
  if (r.status === 429) return "quota or rate limit reached";
  if (r.status === 404) return "model or voice not found";
  return r.status >= 500 ? `provider error (${r.status})` : `request rejected (${r.status})`;
}

export async function callProvider(
  id: VaultProviderId,
  key: string,
  q: AiRequest,
): Promise<{ text?: string; audioBase64?: string; reason?: string }> {
  if (id === "elevenlabs") {
    const voiceId = modelFor("elevenlabs");
    const res = await send({
      url: `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
      headers: { "xi-api-key": key, Accept: "audio/mpeg" },
      body: {
        text: q.command.slice(0, 3500),
        model_id: TTS_PROVIDERS.elevenlabs.model,
        voice_settings: { stability: 0.45, similarity_boost: 0.78 },
      },
    });
    if (res.status !== 200) return { reason: reason(res) };
    return res.body ? { text: "Audio synthesized", audioBase64: res.body } : { reason: "empty audio" };
  }
  const res = await send(buildCall(id, key, q));
  if (res.status !== 200) return { reason: reason(res) };
  try {
    const text = readText(id, JSON.parse(res.body));
    return text ? { text } : { reason: "empty reply" };
  } catch {
    return { reason: "unreadable reply" };
  }
}

export async function askDirect(kind: "code" | "fast", q: AiRequest): Promise<AiResult | null> {
  const failures: Failure[] = [];
  let tried = false;
  for (const id of config.chains[kind] as ProviderId[]) {
    const key = await keyFor(id);
    if (!key) continue;
    tried = true;
    const out = await callProvider(id, key, q);
    if (out.text) return { id, reply: out.text, failures };
    failures.push({ id, reason: out.reason! });
  }
  return tried ? { id: null, reply: "", failures } : null;
}

export const describe = (f: Failure[]) => f.map((x) => `${PROVIDERS[x.id].name}: ${x.reason}`).join("; ");
