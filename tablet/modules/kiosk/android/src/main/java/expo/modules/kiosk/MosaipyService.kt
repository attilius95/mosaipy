package expo.modules.kiosk

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import org.json.JSONObject

/**
 * The foreground service, a single generic one: a persistent notification that keeps the
 * process alive (music, recording, Bluetooth, location, syncing) even with the screen off
 * or another app in front. The mini app chooses the types.
 * It must be declared in the manifest: it couldn't be added later without a new APK.
 */
class MosaipyService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val o = try { JSONObject(intent?.getStringExtra("json") ?: "{}") } catch (_: Exception) { JSONObject() }
    try {
      val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (Build.VERSION.SDK_INT >= 26) {
        nm.createNotificationChannel(NotificationChannel(CHANNEL, o.optString("channel", "Mosaipy"), NotificationManager.IMPORTANCE_LOW))
      }
      val launch = packageManager.getLaunchIntentForPackage(packageName)
      val pi = launch?.let { PendingIntent.getActivity(this, 0, it, if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE else 0) }
      @Suppress("DEPRECATION")
      val b = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else Notification.Builder(this)
      b.setContentTitle(o.optString("title", "Mosaipy"))
        .setContentText(o.optString("text", ""))
        // A plain system icon: the app's adaptive icon crashes Android 8.0.
        .setSmallIcon(android.R.drawable.ic_dialog_info)
        .setOngoing(true)
      if (pi != null) b.setContentIntent(pi)
      val n = b.build()
      latest = n
      if (Build.VERSION.SDK_INT >= 29) {
        try { startForeground(ID, n, types(o)) }
        // A type the system rejects (missing permission): fall back to "media", which always
        // works. Leaving without startForeground would crash the app (Android 8+).
        catch (e: Throwable) { startForeground(ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK) }
      } else startForeground(ID, n)
    } catch (e: Throwable) {
      Bridge.emit(JSONObject().put("type", "service").put("state", "error").put("error", "${e.javaClass.simpleName}: ${e.message ?: ""}"))
      try {
        val n = latest ?: (if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else @Suppress("DEPRECATION") Notification.Builder(this))
          .setSmallIcon(android.R.drawable.ic_dialog_info).build()
        if (Build.VERSION.SDK_INT >= 29) startForeground(ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK) else startForeground(ID, n)
      } catch (_: Throwable) {}
      stopSelf()
      return START_NOT_STICKY
    }
    Bridge.emit(JSONObject().put("type", "service").put("state", "active"))
    return START_STICKY
  }

  private var latest: Notification? = null

  private fun has(p: String) = Build.VERSION.SDK_INT < 23 || checkSelfPermission(p) == android.content.pm.PackageManager.PERMISSION_GRANTED

  /**
   * The requested types, keeping only those whose permission is already granted (otherwise
   * Android 14+ refuses). "dataSync" isn't offered: from Android 15 it is allowed only 6
   * hours a day, and a kiosk is always on; "media" is used instead, which doesn't expire.
   */
  private fun types(o: JSONObject): Int {
    if (Build.VERSION.SDK_INT < 29) return 0
    val a = o.optJSONArray("types") ?: org.json.JSONArray().put("media")
    var t = 0
    for (i in 0 until a.length()) t = t or when (a.getString(i)) {
      "device" -> ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
      "location" -> if (has(android.Manifest.permission.ACCESS_COARSE_LOCATION) || has(android.Manifest.permission.ACCESS_FINE_LOCATION)) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else 0
      "camera" -> if (Build.VERSION.SDK_INT >= 30 && has(android.Manifest.permission.CAMERA)) ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA else 0
      // Screen capture: first the consent is needed (system.startForResult with
      // MediaProjectionManager.createScreenCaptureIntent), then the service with this type.
      "projection" -> ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
      "microphone" -> if (Build.VERSION.SDK_INT >= 30 && has(android.Manifest.permission.RECORD_AUDIO)) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
      else -> ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
    }
    return if (t == 0) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK else t
  }

  companion object {
    private const val CHANNEL = "mosaipy-service"
    private const val ID = 7070

    /** Empty json = stop; otherwise {title, text, types[]} starts or updates. */
    fun command(c: Context, json: String): Boolean = try {
      val i = Intent(c, MosaipyService::class.java)
      if (json.isBlank()) { c.stopService(i); true }
      else {
        i.putExtra("json", json)
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i) else c.startService(i)
        true
      }
    } catch (e: Throwable) {
      Bridge.emit(JSONObject().put("type", "service").put("state", "error").put("error", "${e.javaClass.simpleName}: ${e.message ?: ""}"))
      false
    }
  }
}
