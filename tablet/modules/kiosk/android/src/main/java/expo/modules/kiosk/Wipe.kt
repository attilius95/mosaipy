package expo.modules.kiosk

import android.app.admin.DevicePolicyManager
import android.content.Context
import android.content.Intent
import android.database.sqlite.SQLiteDatabase
import android.os.Build
import java.io.File

/**
 * Wiping the tablet when it leaves its account (or changes server), in native code.
 *
 * [request] only marks the wipe as due and ends the process: the mini app's JavaScript (and
 * every thread it started) dies with it. [runIfPending] runs at the next start, from
 * Application.onCreate (KioskPackage), before React Native loads any JavaScript: no mini
 * app is running yet that could write its data back, keep a timer or undo a step.
 *
 * What goes: the app's storage (except the setup done and the "always ask" choice, and the
 * server unless a new one was asked for), the screen's key and PIN protection, the mini
 * apps' files, WebView data, caches, the apps mini apps installed as Device Owner and the
 * policies they may have set.
 */
object Wipe {
  private const val PREFS = "mosaipy.wipe"
  // Keys of the app's storage (AsyncStorage, tablet/src) kept across a wipe.
  private const val KEY_SET_UP = "mosaipy.set-up"
  private const val KEY_ALWAYS_CONFIRM = "mosaipy.always-confirm"
  private const val KEY_SERVER = "mosaipy.server"
  // When the setup was done: its 30-minute window (choosing a self-hosted server) survives a
  // wipe, or a wrong address would leave no second try.
  private const val KEY_SET_UP_AT = "mosaipy.set-up-at"
  private const val KEY_SET_UP_CLOCK = "mosaipy.set-up-clock"
  private const val KEY_WIPED = "mosaipy.wiped"
  // The "signed only" publisher key and the newest version seen of each mini app (publisher.ts).
  private val KEYS_PUBLISHER = listOf("mosaipy.publisher", "mosaipy.publisher-seen")

  /**
   * Marks the wipe as due and restarts the app. `next`: the server to use afterwards
   * (an address), "" for the default one, null to keep the current one. `keepPublisher`:
   * the wipe was asked by the server (the screen was unpaired), not by someone at the tablet:
   * the "signed only" pin stays, or whoever controls the server could remove it this way.
   */
  fun request(c: Context, next: String?, keepPublisher: Boolean = false) {
    val prefs = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    // A wipe already due that was asked at the tablet stays that kind.
    val keep = keepPublisher && !(prefs.getBoolean("pending", false) && !prefs.getBoolean("keepPublisher", false))
    prefs.edit()
      .putBoolean("pending", true)
      .putString("next", next ?: "\u0000keep")
      .putBoolean("keepPublisher", keep)
      .commit()
    val launch = c.packageManager.getLaunchIntentForPackage(c.packageName)
    launch?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
    Watchdog.deliberateExit(c)
    try { if (launch != null) c.startActivity(launch) } catch (_: Throwable) {}
    Runtime.getRuntime().exit(0)
  }

  fun pending(c: Context) = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean("pending", false)

  /** At startup, before any JavaScript: does the wipe if one is due. Never throws. */
  fun runIfPending(c: Context) {
    val prefs = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    if (!prefs.getBoolean("pending", false)) return
    // Counted before the steps: if one of them crashes the app three times in a row, the
    // risky native steps are skipped (a tablet stuck restarting would be worse).
    val tries = prefs.getInt("tries", 0) + 1
    prefs.edit().putInt("tries", tries).commit()
    val next = prefs.getString("next", "\u0000keep")
    // The app's storage holds the mini apps' data and the pairing: a wipe that could not
    // clear it is not done. If the few kept keys can't be kept, the whole file goes (the
    // tablet then asks to be set up again); if not even that works, the wipe stays due and is
    // tried again at the next start, up to five times.
    val cleared = try { storage(c, next, prefs.getBoolean("keepPublisher", false)); true } catch (_: Throwable) { dropStorage(c) }
    try { Watchdog.clearSafeMode(c) } catch (_: Throwable) {}
    try { c.getSharedPreferences("SecureStore", Context.MODE_PRIVATE).edit().clear().commit() } catch (_: Throwable) {}
    try { c.getSharedPreferences("mosaipy.network", Context.MODE_PRIVATE).edit().clear().commit() } catch (_: Throwable) {}
    try { Device.filesDir(c).listFiles()?.forEach { it.deleteRecursively() } } catch (_: Throwable) {}
    // WebView data (cookies, web storage, cache): its folders, before any WebView opens them.
    try { c.filesDir.parentFile?.listFiles()?.filter { it.name.startsWith("app_webview") || it.name == "app_textures" }?.forEach { it.deleteRecursively() } } catch (_: Throwable) {}
    for (dir in listOfNotNull(c.cacheDir, c.codeCacheDir)) try { dir.listFiles()?.forEach { it.deleteRecursively() } } catch (_: Throwable) {}
    if (tries <= 3) {
      val dpm = c.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
      val owner = try { dpm.isDeviceOwnerApp(c.packageName) } catch (_: Throwable) { false }
      try { Updates.removeInstalled(c, owner) } catch (_: Throwable) {}
      if (owner) try { resetDevicePolicies(c) } catch (_: Throwable) {}
    }
    if (cleared || tries >= 5) prefs.edit().clear().commit()
  }

  /** The app's storage file and its companions, deleted whole. true if nothing of it is left. */
  private fun dropStorage(c: Context): Boolean = try {
    val file = c.getDatabasePath("RKStorage")
    for (x in listOf("", "-journal", "-wal", "-shm")) File(file.path + x).delete()
    !file.exists()
  } catch (_: Throwable) { false }

  /** The app's storage (AsyncStorage's SQLite database): everything but the few kept keys. */
  private fun storage(c: Context, next: String?, keepPublisher: Boolean) {
    val file = c.getDatabasePath("RKStorage")
    if (!file.exists()) return
    val db = SQLiteDatabase.openDatabase(file.path, null, SQLiteDatabase.OPEN_READWRITE)
    try {
      val keep = mutableListOf(KEY_SET_UP, KEY_ALWAYS_CONFIRM, KEY_SET_UP_AT, KEY_SET_UP_CLOCK)
      if (next == "\u0000keep") keep.add(KEY_SERVER)
      if (keepPublisher) keep.addAll(KEYS_PUBLISHER)
      db.delete("catalystLocalStorage", "key NOT IN (${keep.joinToString(",") { "?" }})", keep.toTypedArray())
      if (next != null && next != "\u0000keep") {
        if (next.isEmpty()) db.delete("catalystLocalStorage", "key = ?", arrayOf(KEY_SERVER))
        else db.execSQL("INSERT OR REPLACE INTO catalystLocalStorage (key, value) VALUES (?, ?)", arrayOf(KEY_SERVER, next))
      }
      // Tells the app it was wiped (it says so on the screen).
      db.execSQL("INSERT OR REPLACE INTO catalystLocalStorage (key, value) VALUES (?, ?)", arrayOf(KEY_WIPED, "1"))
    } finally {
      db.close()
    }
  }

  /**
   * What a mini app may have changed as Device Owner and that would outlive its owner: CA
   * certificates it installed, a global proxy, apps allowed in the kiosk, an always-on VPN,
   * other apps hidden, suspended, made unremovable or set as defaults, user restrictions,
   * powers delegated to other apps. Not everything can be
   * undone this way (a permission granted to another app, say): to hand a tablet over for
   * good, a factory reset is the only complete wipe.
   */
  fun resetDevicePolicies(c: Context): Boolean {
    val dpm = c.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
    if (!dpm.isDeviceOwnerApp(c.packageName)) return false
    val admin = KioskAdmin.component(c)
    try { dpm.uninstallAllUserCaCerts(admin) } catch (_: Exception) {}
    try { dpm.setRecommendedGlobalProxy(admin, null) } catch (_: Exception) {}
    try { dpm.setLockTaskPackages(admin, arrayOf(c.packageName)) } catch (_: Exception) {}
    if (Build.VERSION.SDK_INT >= 24) try { dpm.setAlwaysOnVpnPackage(admin, null, false) } catch (_: Exception) {}
    if (Build.VERSION.SDK_INT >= 30) try { dpm.setFactoryResetProtectionPolicy(admin, null) } catch (_: Exception) {}
    // User restrictions a mini app set (no new users, no factory reset...), except the
    // kiosk's own.
    if (Build.VERSION.SDK_INT >= 24) try {
      val set = dpm.getUserRestrictions(admin)
      for (key in set.keySet()) if (set.getBoolean(key) && key !in KIOSK_RESTRICTIONS) try { dpm.clearUserRestriction(admin, key) } catch (_: Exception) {}
    } catch (_: Exception) {}
    // Powers handed to other apps (certificate install, app restrictions, permission grants...).
    if (Build.VERSION.SDK_INT >= 26) try {
      val scopes = listOf(
        DevicePolicyManager.DELEGATION_CERT_INSTALL, DevicePolicyManager.DELEGATION_APP_RESTRICTIONS,
        DevicePolicyManager.DELEGATION_BLOCK_UNINSTALL, DevicePolicyManager.DELEGATION_PERMISSION_GRANT,
        DevicePolicyManager.DELEGATION_PACKAGE_ACCESS, DevicePolicyManager.DELEGATION_ENABLE_SYSTEM_APP,
      ) + (if (Build.VERSION.SDK_INT >= 28) listOf(DevicePolicyManager.DELEGATION_INSTALL_EXISTING_PACKAGE, DevicePolicyManager.DELEGATION_KEEP_UNINSTALLED_PACKAGES) else emptyList()) +
        (if (Build.VERSION.SDK_INT >= 29) listOf(DevicePolicyManager.DELEGATION_NETWORK_LOGGING, DevicePolicyManager.DELEGATION_CERT_SELECTION) else emptyList())
      val delegates = scopes.flatMap { sc -> try { dpm.getDelegatePackages(admin, sc) ?: emptyList() } catch (_: Exception) { emptyList<String>() } }.toSet()
      for (pkg in delegates) try { dpm.setDelegatedScopes(admin, pkg, emptyList()) } catch (_: Exception) {}
    } catch (_: Exception) {}
    try {
      @Suppress("DEPRECATION")
      val flags = if (Build.VERSION.SDK_INT >= 24) android.content.pm.PackageManager.MATCH_UNINSTALLED_PACKAGES else android.content.pm.PackageManager.GET_UNINSTALLED_PACKAGES
      val others = c.packageManager.getInstalledApplications(flags).map { it.packageName }.filter { it != c.packageName }
      for (pkg in others) {
        try { if (dpm.isApplicationHidden(admin, pkg)) dpm.setApplicationHidden(admin, pkg, false) } catch (_: Exception) {}
        try { if (dpm.isUninstallBlocked(admin, pkg)) dpm.setUninstallBlocked(admin, pkg, false) } catch (_: Exception) {}
        try { dpm.clearPackagePersistentPreferredActivities(admin, pkg) } catch (_: Exception) {}
      }
      if (Build.VERSION.SDK_INT >= 24) try { dpm.setPackagesSuspended(admin, others.toTypedArray(), false) } catch (_: Exception) {}
    } catch (_: Exception) {}
    return true
  }
}
