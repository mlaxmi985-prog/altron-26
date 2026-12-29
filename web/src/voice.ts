// Native Android voice inside the APK, ElevenLabs cloud/phone TTS, Web Speech fallback
import { api, canCloud } from "./api";
import { keyFor } from "./keys";
import { callProvider, getMode } from "./providers";
import { store } from "./storage";
import { toast } from "./ui";

const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
let activeAudio: HTMLAudioElement | null = null;

function playBase64Mp3(b64: string): boolean {
  try {
    stopAudioElement();
    activeAudio = new Audio("data:audio/mpeg;base64," + b64);
    activeAudio.play().catch(() => { /* fallback handled by user/device TTS */ });
    return true;
  } catch {
    return false;
  }
}

function stopAudioElement(): void {
  if (activeAudio) {
    activeAudio.pause();
    activeAudio.src = "";
    activeAudio = null;
  }
}

export function speakLocal(text: string): void {
  if (store.get("locked", false)) return;
  if (window.Android) window.Android.speak(text.slice(0, 3500));
  else if (window.speechSynthesis) {
    speechSynthesis.cancel();
    speechSynthesis.speak(new SpeechSynthesisUtterance(text));
  } else {
    toast("Voice reply is not supported here");
  }
}

export async function speak(text: string): Promise<void> {
  if (store.get("locked", false)) return;
  const preferEleven = store.get("elevenlabs", true);
  if (preferEleven && navigator.onLine && getMode() !== "offline") {
    const key = await keyFor("elevenlabs");
    if (key) {
      const out = await callProvider("elevenlabs", key, { system: "", history: [], command: text });
      if (!store.get("locked", false) && out.audioBase64 && playBase64Mp3(out.audioBase64)) return;
    } else if (canCloud()) {
      try {
        const res = await api<{ ok: boolean; audio_base64?: string }>("/tts", { text }, 25000);
        if (!store.get("locked", false) && res.ok && res.audio_base64 && playBase64Mp3(res.audio_base64)) return;
      } catch { /* fall through to native TTS */ }
    }
  }
  speakLocal(text);
}

export function stopSpeaking(): void {
  stopAudioElement();
  if (window.Android) window.Android.stopSpeaking();
  else window.speechSynthesis?.cancel();
}

export function listen(): void {
  if (store.get("locked", false)) return toast("Locked: unlock in GUARD first");
  if (window.Android) return window.Android.listen();
  if (!Recognition) return toast("Voice input is not supported here");
  const rec = new Recognition();
  window.onVoiceState("listening");
  rec.onresult = (e: any) => {
    window.onVoiceState("idle");
    window.onVoiceResult(e.results[0][0].transcript);
  };
  rec.onerror = (e: any) => {
    window.onVoiceState("idle");
    window.onVoiceError("Voice error: " + e.error);
  };
  rec.onend = () => window.onVoiceState("idle");
  rec.start();
}

export const voiceSupport = () =>
  window.Android
    ? "Android speech services + ElevenLabs TTS with automatic fallback."
    : Recognition
      ? "Browser speech input + ElevenLabs / Web Speech synthesis."
      : "Speech input unavailable in this WebView/browser; typing and ElevenLabs/TTS replies remain active.";
