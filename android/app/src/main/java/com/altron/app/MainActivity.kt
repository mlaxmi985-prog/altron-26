package com.altron.app

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONObject
import java.io.ByteArrayInputStream

private const val HOST = "appassets.androidplatform.net"
private const val SAVE_FILE = 2
private const val PICK_FILE = 3

class MainActivity : Activity() {
    private lateinit var web: WebView
    private lateinit var voice: VoiceController
    private var pendingExport: String? = null
    private var filePicker: ValueCallback<Array<Uri>>? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        web = WebView(this)
        setContentView(web)
        voice = VoiceController(this, ::callJs)

        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.allowFileAccess = false
        web.setWebViewClient(LocalAssets())
        web.setWebChromeClient(FileChooser())
        web.addJavascriptInterface(AltronBridge(this, voice), "Android")
        // A fixed https origin keeps storage stable and allows encryption
        web.loadUrl("https://$HOST/assets/altron.html")
    }

    /** Serves altron.html from the APK and refuses to open any other page. */
    private inner class LocalAssets : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url
            if (url.host != HOST) return null // normal network (your cloud API)
            return if (url.path == "/assets/altron.html") {
                WebResourceResponse("text/html", "utf-8", assets.open("altron.html"))
            } else {
                WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))
            }
        }

        // This signature works on every Android version (newer ones forward to it)
        @Deprecated("Deprecated in Java")
        override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean =
            Uri.parse(url).host != HOST
    }

    private inner class FileChooser : WebChromeClient() {
        override fun onShowFileChooser(
            view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams
        ): Boolean {
            filePicker?.onReceiveValue(null)
            filePicker = callback
            val intent = Intent(Intent.ACTION_GET_CONTENT)
                .addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
            return try {
                startActivityForResult(intent, PICK_FILE)
                true
            } catch (e: ActivityNotFoundException) {
                filePicker = null
                false
            }
        }
    }

    fun exportFile(name: String, content: String) {
        pendingExport = content
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("application/json")
            .putExtra(Intent.EXTRA_TITLE, name)
        try {
            startActivityForResult(intent, SAVE_FILE)
        } catch (e: ActivityNotFoundException) {
            callJs("onVoiceError", "No file app found to save the export")
        }
    }

    /** Sends one safely quoted string to a JavaScript function. */
    fun callJs(function: String, argument: String) {
        runOnUiThread {
            // A late network reply must not touch a closed screen
            if (!isDestroyed) web.evaluateJavascript("$function(${JSONObject.quote(argument)})", null)
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        val uri = if (resultCode == RESULT_OK) data?.data else null
        if (requestCode == PICK_FILE) {
            filePicker?.onReceiveValue(uri?.let { arrayOf(it) })
            filePicker = null
        } else if (requestCode == SAVE_FILE) {
            val content = pendingExport
            pendingExport = null
            if (uri == null || content == null) return
            try {
                contentResolver.openOutputStream(uri)!!.use { it.write(content.toByteArray()) }
                callJs("onExportDone", "Backup saved")
            } catch (e: Exception) {
                callJs("onVoiceError", "Could not save the backup")
            }
        }
    }

    override fun onRequestPermissionsResult(code: Int, permissions: Array<out String>, results: IntArray) {
        voice.onPermissionResult(code, results)
    }

    override fun onPause() {
        voice.cancel()
        super.onPause()
    }

    override fun onDestroy() {
        voice.release()
        web.destroy()
        super.onDestroy()
    }
}
