package expo.modules.kiosk

import android.app.Activity
import android.view.KeyEvent
import android.view.Window
import org.json.JSONObject

/**
 * Physical keys (remotes, keyboards, HID barcode readers, D-pad, volume) as events
 * {type:"key", code, action, repeat, char, source:"window"} for the mini app.
 * Wraps the activity's Window.Callback and passes everything on to the original; the codes
 * in `consume` don't reach Android (for example volume, to use it as a button).
 * In Kotlin and not through the bridge: on Android 5-6 the bridge can't subclass the callback.
 */
class KeyCallbackWrapper(private val inner: Window.Callback, @Volatile var consume: Set<Int>) : Window.Callback by inner {
  fun getWrapped(): Window.Callback = inner
  override fun dispatchKeyEvent(e: KeyEvent): Boolean {
    try {
      Bridge.emit(JSONObject().put("type", "key").put("code", e.keyCode).put("action", e.action)
        .put("repeat", e.repeatCount).put("char", e.unicodeChar).put("source", "window"))
    } catch (_: Throwable) {}
    if (e.keyCode in consume) return true
    return inner.dispatchKeyEvent(e)
  }
}

object Keys {
  /** enabled: wraps (or updates the codes to consume); disabled: puts back the original callback. */
  fun set(a: Activity?, enabled: Boolean, consume: List<Int>): Boolean {
    a ?: return false
    a.runOnUiThread {
      try {
        val w = a.window
        val cb = w.callback
        if (enabled) {
          if (cb is KeyCallbackWrapper) cb.consume = consume.toSet() else w.callback = KeyCallbackWrapper(cb, consume.toSet())
        } else if (cb is KeyCallbackWrapper) w.callback = cb.getWrapped()
      } catch (_: Throwable) {}
    }
    return true
  }
}
