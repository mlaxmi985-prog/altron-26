// Native Android voice inside the APK, Web Speech API in a browser
import { toast } from "./ui";

const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;

export function speak(text: string): void {
  if (window.Android) window.Android.speak(text.slice(0, 3500));
  else if (window.speechSynthesis) {
    speechSynthesis.cancel();
    speechSynthesis.speak(new SpeechSynthesisUtterance(text));
  } else toast("Voice reply is not supported here");
}
export function stopSpeaking(): void {
  if (window.Android) window.Android.stopSpeaking();
  else window.speechSynthesis?.cancel();
}
export function listen(): void {
  if (window.Android) return window.Android.listen();
  if (!Recognition) return toast("Voice input is not supported here");
  const rec = new Recognition();
  rec.onresult = (e: any) => window.onVoiceResult(e.results[0][0].transcript);
  rec.onerror = (e: any) => toast("Voice error: " + e.error);
  rec.start();
  toast("Listening…");
}
export const voiceSupport = () => window.Android
  ? "Using Android speech services. Some phones need internet for voice input."
  : Recognition ? "Using browser voice support." : "Voice input is not supported here. Typing still works.";
