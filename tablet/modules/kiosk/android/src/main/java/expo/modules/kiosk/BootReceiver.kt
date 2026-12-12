package expo.modules.kiosk

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * At boot (and after an APK update) reopens the screen. The permission on the receiver
 * (manifest) is a normal one any app can hold: it doesn't decide who may send. It does no
 * harm: all this does is bring Mosaipy to the front, which is where a kiosk is anyway.
 */
class BootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action !in ACTIONS) return
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return
    launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
    try { context.startActivity(launch) } catch (_: Exception) {}
  }
}

private val ACTIONS = setOf(
  Intent.ACTION_BOOT_COMPLETED,
  "android.intent.action.LOCKED_BOOT_COMPLETED",
  "android.intent.action.QUICKBOOT_POWERON",
  Intent.ACTION_MY_PACKAGE_REPLACED,
)
