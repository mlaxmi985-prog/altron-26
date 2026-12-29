// Optional API keys & HMAC secret: encrypted in IndexedDB when WebCrypto is available,
// with safe in-memory fallback so missing keys or non-HTTPS previews never throw or block.
import { dbAll, dbDel, dbPut } from "./storage";

const DEVICE = "device-key";
const ramKeys = new Map<string, string>();
const hasSubtle = () => typeof window !== "undefined" && !!window.isSecureContext && !!window.crypto?.subtle;

async function deviceKey(): Promise<CryptoKey | null> {
  if (!hasSubtle()) return null;
  try {
    const found = (await dbAll("keys")).find((k) => k.id === DEVICE);
    if (found?.key) return found.key;
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    await dbPut("keys", { id: DEVICE, time: Date.now(), key });
    return key;
  } catch {
    return null;
  }
}

export async function saveKey(id: string, value: string): Promise<{ persisted: boolean }> {
  if (!value) return { persisted: false };
  const devKey = await deviceKey();
  if (!devKey) {
    ramKeys.set(id, value);
    return { persisted: false };
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, devKey, new TextEncoder().encode(value));
  await dbPut("keys", { id, time: Date.now(), iv, data, tail: value.slice(-4) });
  ramKeys.delete(id);
  return { persisted: true };
}

export async function keyFor(id: string): Promise<string | null> {
  if (ramKeys.has(id)) return ramKeys.get(id)!;
  if (!hasSubtle()) return null;
  try {
    const row = (await dbAll("keys")).find((k) => k.id === id);
    if (!row?.iv || !row.data) return null;
    const devKey = await deviceKey();
    if (!devKey) return null;
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: row.iv }, devKey, row.data);
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

export async function removeKey(id: string): Promise<void> {
  ramKeys.delete(id);
  await dbDel("keys", id);
}

export async function keyTails(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  try {
    for (const k of await dbAll("keys")) {
      if (k.id !== DEVICE) out[k.id] = k.tail ?? "";
    }
  } catch {
    /* keep session fallback */
  }
  for (const [id, val] of ramKeys.entries()) {
    out[id] = val.slice(-4);
  }
  return out;
}
