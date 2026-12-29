// API keys: encrypted in IndexedDB with a non-extractable device key.
// They are never part of the Vault export, cloud sync, history or logs.
import { requireSecure } from "./crypto";
import { dbAll, dbDel, dbPut } from "./storage";

const DEVICE = "device-key";
async function deviceKey(): Promise<CryptoKey> {
  requireSecure();
  const found = (await dbAll("keys")).find((k) => k.id === DEVICE);
  if (found?.key) return found.key;
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  await dbPut("keys", { id: DEVICE, time: Date.now(), key });
  return key;
}
export async function saveKey(id: string, value: string): Promise<void> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await deviceKey(), new TextEncoder().encode(value));
  await dbPut("keys", { id, time: Date.now(), iv, data, tail: value.slice(-4) });
}
export async function keyFor(id: string): Promise<string | null> {
  try {
    const row = (await dbAll("keys")).find((k) => k.id === id);
    if (!row?.iv || !row.data) return null;
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: row.iv }, await deviceKey(), row.data);
    return new TextDecoder().decode(plain);
  } catch { return null; }
}
export const removeKey = (id: string) => dbDel("keys", id);
export async function keyTails(): Promise<Record<string, string>> {
  const rows = (await dbAll("keys")).filter((k) => k.id !== DEVICE);
  return Object.fromEntries(rows.map((k) => [k.id, k.tail ?? ""]));
}
