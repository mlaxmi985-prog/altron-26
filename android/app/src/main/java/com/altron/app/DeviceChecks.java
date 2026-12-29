package com.altron.app;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.BatteryManager;
import android.os.Build;
import android.speech.SpeechRecognizer;

import org.json.JSONException;
import org.json.JSONObject;

/** Hardware and permission checks, written in Java. */
public final class DeviceChecks {
    private DeviceChecks() { }

    public static boolean hasMicrophone(Context context) {
        return context.checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
    }

    public static String report(Context context) {
        BatteryManager battery = (BatteryManager) context.getSystemService(Context.BATTERY_SERVICE);
        try {
            return new JSONObject()
                    .put("model", Build.MODEL)
                    .put("android", Build.VERSION.RELEASE)
                    .put("battery", battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY))
                    .put("microphone", hasMicrophone(context))
                    .put("speech", SpeechRecognizer.isRecognitionAvailable(context))
                    .put("lastCheck", SyncJobService.Companion.lastCheck(context))
                    .toString();
        } catch (JSONException e) {
            return "{}";
        }
    }
}
