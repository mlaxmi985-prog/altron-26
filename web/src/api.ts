// Calls to the Python FastAPI executor backend, including HMAC-SHA256 signing
import { keyFor } from "./keys";
import { store } from "./storage";

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export const cloudUrl = () => store.get("url", "");
export const canCloud = () => !!cloudUrl() && navigator.onLine && store.get<string>("mode", "auto") !== "offline";

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signHmac(method: string, path: string, bodyText: string): Promise<Record<string, string>> {
  const secret = await keyFor("hmac-secret");
  if (!secret || typeof crypto === "undefined" || !crypto.subtle) return {};
  const ts = String(Math.floor(Date.now() / 1000));
  const enc = new TextEncoder();
  const bodyHash = await sha256Hex(enc.encode(bodyText));
  const canonical = enc.encode(`${ts}.${method.toUpperCase()}.${path}.${bodyHash}`);
  const cryptoKey = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, canonical);
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { "X-Altron-Timestamp": ts, "X-Altron-Signature": hex };
}

export async function api<T>(path: string, body?: unknown, ms = 60000, signed = false): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  const method = body === undefined ? "GET" : "POST";
  const bodyText = body === undefined ? "" : JSON.stringify(body);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Altron-Token": store.get("token", ""),
  };
  if (signed) {
    Object.assign(headers, await signHmac(method, path.split("?")[0], bodyText));
  }
  try {
    const res = await fetch(cloudUrl() + path, {
      method,
      headers,
      body: body === undefined ? undefined : bodyText,
      signal: ctl.signal,
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new ApiError(typeof json.detail === "string" ? json.detail : "Server error " + res.status, res.status);
    }
    return json as T;
  } finally {
    clearTimeout(timer);
  }
}
