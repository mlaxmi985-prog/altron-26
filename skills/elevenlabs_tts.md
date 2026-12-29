# ElevenLabs TTS Pacing & Voice Skill

## Voice Formatting Rules
- Use natural Hindi/Hinglish conversational phrasing (`Friendly Beast Mode`: warm, crisp, F.R.I.D.A.Y./Maya cadence).
- Insert short pause cues (`...` or `<break time="0.4s" />` only where supported; prefer ellipses `...` and em-dashes `—` for clean multilingual pacing across ElevenLabs `eleven_multilingual_v2` and Android fallback TTS).
- Keep narration chunks under 3,500 characters per call.

## Fallback Strategy
- Primary: Backend `POST /tts` using `ELEVENLABS_API_KEY` env var (or phone-vault key via native `ProviderHttp` in APK).
- Fallback: If quota (`429`), invalid key (`401`), or offline occurs, immediately fall back to native Android `TextToSpeech` or browser `speechSynthesis` without blocking the UI.
