// Auto-routing: same table (agents.json) and same scoring as runner/executor_api.py
import config from "../../agents.json";
import type { Route } from "./types";

export const SQUADS: Record<string, Record<string, string>> = config.squads;
export const SQUAD_INFO: Record<string, string> = config.squad_info;
export const OMEGA = config.supervisor;
export const BLOCKED = new RegExp(config.blocked, "i");
export const AGENT_COUNT = 1 + Object.values(SQUADS).reduce((n, s) => n + Object.keys(s).length, 0);

function matches(words: string, text: string): number {
  let hits = 0;
  for (const w of words.split("|")) {
    const esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp("(?<![\\p{L}\\p{N}_])" + esc + "(?![\\p{L}\\p{N}_])", "u").test(text)) {
      hits += w.split(" ").length;
    }
  }
  return hits;
}

export function route(command: string, override = ""): Route {
  const text = command.toLowerCase();
  const boss: Route = { squad: OMEGA.squad, agent: OMEGA.agent };
  if (override === OMEGA.squad || (!SQUADS[override] && matches(OMEGA.keywords, text))) return boss;
  let best: Route = SQUADS[override] ? { squad: override, agent: Object.keys(SQUADS[override])[0] } : boss;
  let score = 0;
  for (const squad of SQUADS[override] ? [override] : Object.keys(SQUADS)) {
    let total = 0, top = 0, topAgent = "";
    for (const [agent, words] of Object.entries(SQUADS[squad])) {
      const hits = matches(words, text);
      total += hits;
      if (hits > top) {
        top = hits;
        topAgent = agent;
      }
    }
    if (total > score) {
      score = total;
      best = { squad, agent: topAgent || Object.keys(SQUADS[squad])[0] };
    }
  }
  return best;
}
