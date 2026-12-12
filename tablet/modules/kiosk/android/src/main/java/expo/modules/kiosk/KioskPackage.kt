package expo.modules.kiosk

import android.app.Application
import android.content.Context
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package

/**
 * Hooks into the app's start (Application.onCreate), before React Native loads any
 * JavaScript: a wipe that is due happens there, out of every mini app's reach (Wipe.kt).
 */
class KioskPackage : Package {
  override fun createApplicationLifecycleListeners(context: Context): List<ApplicationLifecycleListener> =
    listOf(object : ApplicationLifecycleListener {
      override fun onCreate(application: Application) {
        Wipe.runIfPending(application)
      }
    })
}
