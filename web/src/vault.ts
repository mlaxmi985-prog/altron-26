// Vault CRUD, backup and cloud database sync
import { api, canCloud } from "./api";
import { adoptKeys, pack, savedKeys, unpack } from "./crypto";
import { dbAll, dbPut, store, uid } from "./storage";
import type { Keys, Note } from "./types";
import { $, card, confirmTap, input, on, toast } from "./ui";

export async function addNote(text: string): Promise<void> {
  const now = Date.now();
  await dbPut("notes", { id: uid(), time: now, updated: now, ...await pack(text) });
  await renderNotes();
}

let renderRun = 0;
export async function renderNotes(): Promise<void> {
  const run = ++renderRun, q = input("search").value.toLowerCase();
  const rows: [Note, string | null][] = [];
  for (const n of (await dbAll("notes")).reverse()) {
    if (n.deleted) continue;
    const text = await unpack(n);
    if (!q || text?.toLowerCase().includes(q)) rows.push([n, text]);
  }
  if (run !== renderRun) return; // a newer refresh replaced this one
  $("notes").textContent = rows.length ? "" : "No notes found.";
  for (const [n, text] of rows.slice(0, 200)) {
    const c = card($("notes"), new Date(n.time).toLocaleString() + (n.enc ? " · encrypted" : ""), text ?? "Locked: enter the passphrase");
    const del = document.createElement("button");
    del.textContent = "Delete"; del.style.cssText = "display:block;margin-top:8px";
    on(del, async () => {
      if (!confirmTap(del)) return;
      // Keep an empty marker so the deletion also reaches the cloud
      await dbPut("notes", { id: n.id, time: n.time, updated: Date.now(), deleted: true });
      await renderNotes(); toast("Note deleted");
    });
    c.append(del);
  }
}

export async function backupJson(): Promise<string> {
  const notes = (await dbAll("notes")).filter((n) => !n.deleted);
  return JSON.stringify({ app: "altron", ...savedKeys(), notes }, null, 2);
}

/** Adopt another device's encryption setup, unless that would orphan local notes. */
async function matchKeys(keys: Keys): Promise<void> {
  if (savedKeys()?.salt === keys.salt) return;
  if ((await dbAll("notes")).some((n) => n.enc)) throw new Error("Different passphrase setup: encrypted notes would be lost");
  adoptKeys(keys);
}

export async function importBackup(raw: string): Promise<number> {
  const data = JSON.parse(raw);
  if (data.app !== "altron" || !Array.isArray(data.notes)) throw new Error("Not an ALTRON backup");
  const notes: Note[] = data.notes.filter((n: any) =>
    typeof n.id === "string" && typeof n.time === "number" && (typeof n.text === "string" || n.enc));
  if (notes.some((n) => n.enc)) await matchKeys({ salt: data.salt, check: data.check });
  for (const n of notes) await dbPut("notes", { ...n, updated: Date.now(), deleted: false });
  await renderNotes();
  return notes.length;
}

let syncing = false;
export async function syncVault(): Promise<number> {
  if (!canCloud()) throw new Error("Cloud is not available");
  if (store.get("locked", false)) throw new Error("System is locked");
  if (syncing) throw new Error("Sync already running");
  syncing = true;
  try {
    const remote = await api<{ keys: Keys | null }>("/sync/keys");
    if (remote.keys) await matchKeys(remote.keys);
    const notes = (await dbAll("notes")).map((n) => ({
      id: n.id, time: n.time, updated: n.updated ?? n.time, deleted: !!n.deleted, text: n.text ?? null, enc: n.enc ?? null,
    }));
    const res = await api<{ notes: Note[]; keys: Keys | null }>("/sync", { notes, keys: savedKeys() });
    if (res.keys) await matchKeys(res.keys);
    // Re-read so edits made while waiting are not overwritten
    const local = new Map((await dbAll("notes")).map((n) => [n.id, n.updated ?? n.time]));
    for (const n of res.notes) if ((n.updated ?? 0) >= (local.get(n.id) ?? 0)) await dbPut("notes", n);
    await renderNotes();
    return res.notes.filter((n) => !n.deleted).length;
  } finally { syncing = false; }
}
