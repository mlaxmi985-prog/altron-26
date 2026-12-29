package com.altron.app

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import java.net.HttpURLConnection
import java.net.URL
import java.text.DateFormat
import java.util.Date
import kotlin.concurrent.thread

private const val JOB_ID = 1
private const val PREFS = "altron"

/** Background service: Android runs it about every 15 minutes to check the cloud server. */
class SyncJobService : JobService() {
    override fun onStartJob(params: JobParameters): Boolean {
        val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val url = prefs.getString("url", "") ?: ""
        if (!url.startsWith("https://")) return false
        thread {
            val result = try {
                val connection = URL("$url/health").openConnection() as HttpURLConnection
                connection.connectTimeout = 30000
                connection.readTimeout = 30000
                val code = connection.responseCode
                connection.disconnect()
                if (code == 200) "server OK" else "server error $code"
            } catch (e: Exception) {
                "server unreachable"
            }
            val time = DateFormat.getDateTimeInstance().format(Date())
            prefs.edit().putString("lastCheck", "$result at $time").apply()
            jobFinished(params, false)
        }
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean = false

    companion object {
        fun configure(context: Context, enabled: Boolean, url: String) {
            val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as JobScheduler
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            if (!enabled) {
                scheduler.cancel(JOB_ID)
                prefs.edit().clear().apply()
                return
            }
            prefs.edit().putString("url", url).apply()
            val job = JobInfo.Builder(JOB_ID, ComponentName(context, SyncJobService::class.java))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(15 * 60 * 1000L)
                .build()
            scheduler.schedule(job)
        }

        fun lastCheck(context: Context): String =
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .getString("lastCheck", null) ?: "not run yet"
    }
}
