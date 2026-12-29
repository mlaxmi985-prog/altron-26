// Settings in localStorage, data in IndexedDB, both with in-memory fallback
import type { Schema, StoreName } from "./types";

const memory: Record<string, unknown> = {};
export const store = {
  get<T>(k: string, fallback: T): T {
    try {
      const v = localStorage.getItem("altron." + k);
      return v === null ? fallback : (JSON.parse(v) as T);
    } catch { return k in memory ? (memory[k] as T) : fallback; }
  },
  set(k: string, v: unknown): void {
    memory[k] = v;
    try { localStorage.setItem("altron." + k, JSON.stringify(v)); } catch { /* memory copy is kept */ }
  },
  clear(): void {
    for (const k in memory) delete memory[k];
    try { Object.keys(localStorage).filter((k) => k.startsWith("altron.")).forEach((k) => localStorage.removeItem(k)); } catch { /* storage blocked */ }
  },
};

export const STORES: StoreName[] = ["notes", "history", "outbox", "logs", "keys"];
const ram = new Map<StoreName, Map<string, any>>(STORES.map((s) => [s, new Map()]));
let dbPromise: Promise<IDBDatabase | null> | null = null;

function open(): Promise<IDBDatabase | null> {
  dbPromise ??= new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 3000); // never wait forever
    const give = (db: IDBDatabase | null) => { clearTimeout(timer); resolve(db); };
    try {
      const req = indexedDB.open("altron", 2);
      req.onupgradeneeded = () => STORES.filter((s) => !req.result.objectStoreNames.contains(s))
        .forEach((s) => req.result.createObjectStore(s, { keyPath: "id" }));
      req.onsuccess = () => {
        req.result.onversionchange = () => { req.result.close(); dbPromise = null; };
        req.result.onclose = () => { dbPromise = null; };
        give(req.result);
      };
      req.onerror = () => give(null);
    } catch { give(null); }
  });
  return dbPromise;
}

async function tx(name: StoreName, mode: IDBTransactionMode,
                  work: (os: IDBObjectStore) => IDBRequest): Promise<any> {
  const db = await open();
  if (!db) return undefined;
  return new Promise((resolve, reject) => {
    const t = db.transaction(name, mode);
    const req = work(t.objectStore(name));
    t.oncomplete = () => resolve(req.result);
    t.onerror = t.onabort = () => reject(t.error ?? new Error("Storage error"));
  });
}

export async function dbPut<S extends StoreName>(s: S, item: Schema[S]): Promise<void> {
  if (await open()) await tx(s, "readwrite", (os) => os.put(item));
  else ram.get(s)!.set(item.id, item);
}
export async function dbDel(s: StoreName, id: string): Promise<void> {
  if (await open()) await tx(s, "readwrite", (os) => os.delete(id));
  else ram.get(s)!.delete(id);
}
export async function dbClear(s: StoreName): Promise<void> {
  if (await open()) await tx(s, "readwrite", (os) => os.clear());
  else ram.get(s)!.clear();
}
export async function dbAll<S extends StoreName>(s: S): Promise<Schema[S][]> {
  const rows: Schema[S][] = (await open())
    ? await tx(s, "readonly", (os) => os.getAll())
    : [...ram.get(s)!.values()];
  return rows.sort((a, b) => a.time - b.time);
}
export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export async function trim(s: StoreName, keep: number): Promise<void> {
  const all = await dbAll(s);
  for (const old of all.slice(0, Math.max(0, all.length - keep))) await dbDel(s, old.id);
}
export async function log(message: string): Promise<void> {
  try { await dbPut("logs", { id: uid(), time: Date.now(), message }); await trim("logs", 100); }
  catch { /* logging must never break a command */ }
}
