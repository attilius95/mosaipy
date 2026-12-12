package expo.modules.kiosk

import android.app.admin.DeviceAdminReceiver
import android.content.ComponentName
import android.content.Context

/**
 * The receiver Android requires for a Device Owner. It only activates with:
 *   adb shell dpm set-device-owner com.mosaipy.tablet/expo.modules.kiosk.KioskAdmin
 *
 * Android stores the Device Owner by component name: renaming this class would silently drop
 * Device Owner on tablets that have it (only a factory reset could restore it).
 */
open class KioskAdmin : DeviceAdminReceiver() {
  companion object {
    /** The component declared in the manifest. */
    val componentClassName: String = KioskAdmin::class.java.name

    fun component(c: Context) = ComponentName(c, KioskAdmin::class.java)
  }
}
