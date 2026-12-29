package com.altron.app

import android.util.Base64
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/** HTTPS POST for the AI & ElevenLabs providers only. Native calls avoid browser CORS limits. */
object ProviderHttp {
    private val HOSTS = setOf(
        "api.anthropic.com",
        "api.openai.com",
        "generativelanguage.googleapis.com",
        "api.deepseek.com",
        "api.elevenlabs.io"
    )

    fun post(id: String, url: String, headersJson: String, body: String, done: (String) -> Unit) {
        thread {
            var status = 0
            var reply = ""
            var connection: HttpURLConnection? = null
            try {
                val target = URL(url)
                require(target.protocol == "https" && target.host in HOSTS) { "Host not allowed" }
                val open = target.openConnection() as HttpURLConnection
                connection = open
                open.requestMethod = "POST"
                open.instanceFollowRedirects = false // a key must never follow a redirect
                open.connectTimeout = 20000
                open.readTimeout = 110000
                open.doOutput = true
                val headers = JSONObject(headersJson)
                for (name in headers.keys()) open.setRequestProperty(name, headers.getString(name))
                open.outputStream.use { it.write(body.toByteArray()) }
                status = open.responseCode
                val stream = if (status < 400) open.inputStream else open.errorStream
                val contentType = open.contentType ?: ""
                reply = if (status in 200..299 && contentType.startsWith("audio/")) {
                    val bytes = stream?.readBytes() ?: ByteArray(0)
                    Base64.encodeToString(bytes, Base64.NO_WRAP)
                } else {
                    stream?.bufferedReader()?.use { it.readText() } ?: ""
                }
            } catch (e: Exception) {
                status = 0 // unreachable, timed out or not allowed
            } finally {
                connection?.disconnect()
            }
            done(JSONObject().put("id", id).put("status", status).put("body", reply).toString())
        }
    }
}
