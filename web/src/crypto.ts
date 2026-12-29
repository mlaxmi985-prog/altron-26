// AES-GCM with a PBKDF2 key from your passphrase. The key stays in memory only.
import { store } from "./storage";
import type { Box, Keys, Packed } from "./types";

let key: CryptoKey | null = null;
export const forgetKey = () => { key = null; };

const b64 = (u: Uint8Array) => { let s = ""; u.forEach((c) => (s += String.fromCharCode(c))); return btoa(s); };
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

export function requireSecure(): void {
  if (!window.isSecureContext || !crypto.subtle) throw new Error("This needs the APK or an https page");
}
async function derive(text: string, salt: string): Promise<Uint8Array<ArrayBuffer>> {
  requireSecure();
  const raw = await crypto.subtle.importKey("raw", new TextEncoder().encode(text), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: unb64(salt), iterations: 210000 }, raw, 256));
}
export const newSalt = () => b64(random(16));
export const pinHash = async (pin: string, salt: string) => b64(await derive(pin, salt));

async function seal(text: string, k: CryptoKey): Promise<Box> {
  const iv = random(12);
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, new TextEncoder().encode(text));
  return { iv: b64(iv), data: b64(new Uint8Array(data)) };
}
async function openBox(box: Box, k: CryptoKey): Promise<string> {
  return new TextDecoder().decode(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(box.iv) }, k, unb64(box.data)));
}
/** Throws OperationError when the passphrase is wrong. */
export async function useKey(passphrase: string): Promise<void> {
  requireSecure();
  let salt = store.get<string | null>("salt", null);
  if (!salt) { salt = newSalt(); store.set("salt", salt); }
  const bytes = await derive(passphrase, salt);
  const k = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  const check = store.get<Box | null>("check", null);
  if (check) await openBox(check, k);
  else store.set("check", await seal("altron", k));
  key = k;
}
export const savedKeys = (): Keys | null => {
  const salt = store.get<string | null>("salt", null), check = store.get<Box | null>("check", null);
  return salt && check ? { salt, check } : null;
};
export function adoptKeys(keys: Keys): void {
  store.set("salt", keys.salt); store.set("check", keys.check); key = null;
}
export const pack = async (text: string): Promise<Packed> => (key ? { enc: await seal(text, key) } : { text });
export async function unpack(item: Packed): Promise<string | null> {
  if (!item.enc) return item.text ?? null;
  if (!key) return null;
  try { return await openBox(item.enc, key); } catch { return null; }
}
