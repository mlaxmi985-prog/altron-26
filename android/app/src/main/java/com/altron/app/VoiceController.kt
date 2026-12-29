package com.altron.app

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech

private const val MIC_REQUEST = 10

/** SpeechRecognizer and TextToSpeech. All methods must run on the UI thread. */
class VoiceController(private val activity: Activity, private val send: (String, String) -> Unit) {
    private var recognizer: SpeechRecognizer? = null
    private val tts = TextToSpeech(activity) { }

    fun speak(text: String) {
        @Suppress("DEPRECATION")
        tts.speak(text, TextToSpeech.QUEUE_FLUSH, null)
    }

    fun stopSpeaking() {
        tts.stop()
    }

    fun listen() {
        if (!DeviceChecks.hasMicrophone(activity)) {
            activity.requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), MIC_REQUEST)
            return
        }
        if (!SpeechRecognizer.isRecognitionAvailable(activity)) {
            send("onVoiceError", "No speech service on this phone")
            return
        }
        tts.stop()
        recognizer?.destroy()
        recognizer = SpeechRecognizer.createSpeechRecognizer(activity).apply {
            setRecognitionListener(Listener())
            startListening(
                Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).putExtra(
                    RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM
                )
            )
        }
        send("onVoiceState", "listening")
    }

    fun onPermissionResult(code: Int, results: IntArray) {
        if (code != MIC_REQUEST) return
        if (results.firstOrNull() == PackageManager.PERMISSION_GRANTED) listen()
        else send("onVoiceError", "Microphone permission denied")
    }

    fun cancel() {
        recognizer?.cancel()
        send("onVoiceState", "idle")
    }

    fun release() {
        recognizer?.destroy()
        recognizer = null
        tts.shutdown()
    }

    private inner class Listener : RecognitionListener {
        override fun onResults(results: Bundle?) {
            send("onVoiceState", "idle")
            val words = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
            val best = words?.firstOrNull()
            if (best != null) send("onVoiceResult", best)
        }

        override fun onError(error: Int) {
            send("onVoiceError", when (error) {
                SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "Did not catch that"
                SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "Voice input needs internet"
                SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Microphone permission denied"
                else -> "Voice error $error"
            })
        }

        override fun onReadyForSpeech(params: Bundle?) {}
        override fun onBeginningOfSpeech() {}
        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onPartialResults(partialResults: Bundle?) {}
        override fun onEvent(eventType: Int, params: Bundle?) {}
    }
}
