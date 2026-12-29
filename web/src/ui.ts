// DOM helpers. Every button handler is wrapped so errors never freeze the UI.
export const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error("Missing element " + id);
  return el as T;
};
export const input = (id: string) => $<HTMLInputElement>(id);
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

let toastTimer = 0;
export function toast(msg: string): void {
  $("toast").textContent = msg;
  $("toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => $("toast").classList.remove("show"), 2500);
}
/** Run an async task and turn any failure into a toast. */
export function safe(task: () => unknown): void {
  Promise.resolve().then(task).catch((e) => toast("Error: " + message(e)));
}
export function on(target: string | HTMLElement, fn: (el: HTMLElement) => unknown): void {
  const el = typeof target === "string" ? $(target) : target;
  el.addEventListener("click", () => safe(() => fn(el)));
}
export function card(parent: HTMLElement, title: string, body: string): HTMLDivElement {
  const d = document.createElement("div"); d.className = "card";
  const s = document.createElement("small"); s.textContent = title;
  d.append(s, document.createTextNode(body)); // text only: no HTML injection
  parent.append(d); return d;
}
/** Two taps instead of a popup dialog, so nothing can get stuck. */
export function confirmTap(el: HTMLElement): boolean {
  const restore = () => { if (el.dataset.armed) { delete el.dataset.armed; el.textContent = el.dataset.label ?? ""; } };
  if (el.dataset.armed) { restore(); return true; }
  el.dataset.armed = "1"; el.dataset.label = el.textContent ?? ""; el.textContent = "Tap again to confirm";
  setTimeout(restore, 3000);
  return false;
}
