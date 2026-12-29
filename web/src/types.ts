// Shared types for ALTRON-26
export type Persona = "friendly_beast" | "ethical_hacking";
export type TabId = "core" | "voice" | "hud" | "control" | "vault" | "settings" | "guard" | "agents" | "logs";

export interface Route { squad: string; agent: string }
export interface Box { iv: string; data: string }
export interface Keys { salt: string; check: Box }
export interface Packed { text?: string | null; enc?: Box | null }
export interface Item { id: string; time: number }
export interface Note extends Item, Packed { updated?: number; deleted?: boolean }
export interface History extends Item, Packed, Route {}
export interface Queued extends Item, Packed { squad: string; persona?: Persona }
export interface LogLine extends Item { message: string }
export interface KeyRow extends Item { key?: CryptoKey; iv?: Uint8Array<ArrayBuffer>; data?: ArrayBuffer; tail?: string }
export interface Schema { keys: KeyRow; notes: Note; history: History; outbox: Queued; logs: LogLine }
export type StoreName = keyof Schema;

export interface RunResult extends Route {
  reply: string;
  persona?: Persona;
  blocked?: boolean;
  failed?: boolean;
  provider?: string;
  failures?: string[];
}

export interface LocalResult { reply: string; done: boolean }

export interface AndroidBridge {
  speak(text: string): void;
  stopSpeaking(): void;
  listen(): void;
  saveFile(name: string, content: string): void;
  httpPost(id: string, url: string, headersJson: string, body: string): void;
  deviceInfo(): string;
  setBackground(enabled: boolean, url: string): void;
}

declare global {
  interface Window {
    Android?: AndroidBridge;
    SpeechRecognition?: new () => any;
    webkitSpeechRecognition?: new () => any;
    onVoiceResult(text: string): void;
    onVoiceError(message: string): void;
    onVoiceState(state: string): void;
    onExportDone(message: string): void;
    onHttpResult(json: string): void;
  }
}
