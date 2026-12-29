package com.altron.app

import android.webkit.JavascriptInterface

/** Methods the web app can call as window.Android. Only our local page is ever loaded. */
class AltronBridge(private val activity: MainActivity, private val voice: VoiceController) {
    @JavascriptInterface
    fun speak(text: String) = activity.runOnUiThread { voice.speak(text) }

    @JavascriptInterface
    fun stopSpeaking() = activity.runOnUiThread { voice.stopSpeaking() }

    @JavascriptInterface
    fun listen() = activity.runOnUiThread { voice.listen() }

    @JavascriptInterface
    fun saveFile(name: String, content: String) = activity.runOnUiThread { activity.exportFile(name, content) }

    @JavascriptInterface
    fun httpPost(id: String, url: String, headersJson: String, body: String) =
        ProviderHttp.post(id, url, headersJson, body) { activity.callJs("onHttpResult", it) }

    @JavascriptInterface
    fun deviceInfo(): String = DeviceChecks.report(activity)

    @JavascriptInterface
    fun setBackground(enabled: Boolean, url: String) = SyncJobService.configure(activity, enabled, url)
}
