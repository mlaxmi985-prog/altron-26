// Calls to the Python backend, always with a timeout
import { store } from "./storage";

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
export const cloudUrl = () => store.get("url", "");
export const canCloud = () => !!cloudUrl() && navigator.onLine && store.get<string>("mode", "auto") !== "offline";

export async function api<T>(path: string, body?: unknown, ms = 60000): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(cloudUrl() + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-Altron-Token": store.get("token", "") },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctl.signal,
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(typeof json.detail === "string" ? json.detail : "Server error " + res.status, res.status);
    return json as T;
  } finally { clearTimeout(timer); }
}
