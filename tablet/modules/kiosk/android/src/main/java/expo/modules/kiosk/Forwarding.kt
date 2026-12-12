package expo.modules.kiosk

import android.accessibilityservice.AccessibilityService
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.view.KeyEvent
import android.view.accessibility.AccessibilityEvent
import org.json.JSONObject

/**
 * Two services Android wants declared in the APK, generic here: they do nothing on their
 * own, they pass everything to the mini app as events. They are enabled from Android
 * settings (or as Device Owner); the live instance is reachable through the bridge as a
 * special object ("accessibility" / "notifications") for performGlobalAction,
 * dispatchGesture, getActiveNotifications, cancelNotification...
 */
open class MosaipyAccessibilityService : AccessibilityService() {
  companion object { @Volatile var instance: MosaipyAccessibilityService? = null; @Volatile var keys = false; @Volatile var events = false }
  override fun onServiceConnected() { instance = this; Bridge.emit(JSONObject().put("type", "accessibility").put("state", "active")) }
  override fun onDestroy() { if (instance === this) instance = null; super.onDestroy() }
  override fun onInterrupt() {}
  override fun onAccessibilityEvent(e: AccessibilityEvent?) {
    if (!events || e == null) return
    try {
      Bridge.emit(JSONObject().put("type", "accessibility").put("eventType", e.eventType).put("package", e.packageName?.toString() ?: "")
        .put("class", e.className?.toString() ?: "").put("text", e.text?.joinToString(" ") ?: ""))
    } catch (_: Throwable) {}
  }
  // Keys of the whole tablet (even with another app in front): only if the mini app asks for them.
  override fun onKeyEvent(e: KeyEvent?): Boolean {
    if (!keys || e == null) return false
    try { Bridge.emit(JSONObject().put("type", "key").put("code", e.keyCode).put("action", e.action).put("source", "accessibility")) } catch (_: Throwable) {}
    return false
  }
}

open class MosaipyNotificationListener : NotificationListenerService() {
  companion object { @Volatile var instance: MosaipyNotificationListener? = null }
  override fun onListenerConnected() { instance = this }
  override fun onListenerDisconnected() { if (instance === this) instance = null }
  private fun send(state: String, n: StatusBarNotification?) {
    if (n == null) return
    try {
      val x = n.notification?.extras
      Bridge.emit(JSONObject().put("type", "notification").put("state", state).put("package", n.packageName).put("id", n.id)
        .put("key", n.key ?: "").put("title", x?.getCharSequence("android.title")?.toString() ?: "")
        .put("text", x?.getCharSequence("android.text")?.toString() ?: ""))
    } catch (_: Throwable) {}
  }
  override fun onNotificationPosted(n: StatusBarNotification?) = send("posted", n)
  override fun onNotificationRemoved(n: StatusBarNotification?) = send("removed", n)
}
