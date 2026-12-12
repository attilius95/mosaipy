package expo.modules.kiosk

import android.app.PendingIntent
import android.app.admin.DevicePolicyManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import com.facebook.react.modules.network.OkHttpClientProvider
import okhttp3.Request
import java.io.File
import java.security.MessageDigest

/** The app's FileProvider: a subclass, so it doesn't clash in the manifest with the other
 *  FileProviders of the libraries (same android:name = merge conflict). */
class KioskFileProvider : FileProvider()

/**
 * The APK that updates itself.
 *
 * It downloads with React Native's HTTP client (the one that on old tablets has the root
 * certificates added by Certificates.kt), checks the published sha256 and only then hands
 * the file to Android:
 *   - Device Owner: PackageInstaller, silently; at the end MY_PACKAGE_REPLACED reopens the
 *     app (BootReceiver);
 *   - otherwise: Android's install window, which asks for confirmation. From Android 8 the
 *     first time Mosaipy also needs the "install unknown apps" permission: if it is missing
 *     that page opens and the answer is "permission".
 */
object Updates {
  /** The FileProvider authority (see the manifest and res/xml/file_paths.xml). */
  fun authority(c: Context) = "${c.packageName}.files"

  /**
   * At start: deletes the update APKs downloaded earlier (cache/updates) once they are installed, that is when their versionCode is not
   * newer than the running one. Left there, on Android 5 the system installer's task stays in
   * recents pointing at the file, and when memory pressure restarts it, it installs the same
   * APK again and kills the app each time. A newer APK is kept: it may still be waiting for
   * the user's confirmation.
   */
  fun cleanup(context: Context) {
    try {
      val running = (version(context)["versionCode"] as Double).toLong()
      for (name in listOf("updates")) {
        val dir = File(context.cacheDir, name)
        val files = dir.listFiles() ?: continue
        for (f in files) {
          if (!f.name.endsWith(".apk")) continue
          @Suppress("DEPRECATION")
          val info = try { context.packageManager.getPackageArchiveInfo(f.path, 0) } catch (_: Throwable) { null }
          @Suppress("DEPRECATION")
          val code = info?.let { if (Build.VERSION.SDK_INT >= 28) it.longVersionCode else it.versionCode.toLong() }
          if (code == null || code <= running) f.delete()
        }
        if (dir.listFiles()?.isEmpty() == true) dir.delete()
      }
    } catch (_: Throwable) {}
  }

  fun version(context: Context): Map<String, Any> {
    val info = context.packageManager.getPackageInfo(context.packageName, 0)
    @Suppress("DEPRECATION")
    val code = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()
    return mapOf("versionCode" to code.toDouble(), "versionName" to (info.versionName ?: ""))
  }

  /**
   * "installing" | "confirm" | "permission" | "checksum" | "signature" | "error: ..."
   * self = the update of Mosaipy itself: sha256 is mandatory, and the APK must be the same
   * package with the same signature (a compromised server can't replace Mosaipy with another
   * app), and the install session is bound to Mosaipy's package.
   * self = false (installApk, from a mini app): any app. Without Device Owner, Android asks the
   * person at the tablet. As Device Owner it installs silently any APK whose sha256 the mini
   * app gives: whoever controls the account (or the server) can install apps (see SECURITY.md).
   */
  fun install(context: Context, url: String, sha256: String, deviceOwner: Boolean, self: Boolean = true): String {
    if (sha256.isEmpty() && (self || deviceOwner)) return "checksum"
    val dir = File(context.cacheDir, "updates").apply { mkdirs() }
    // Mosaipy's own update and an app a mini app installs never share the file: one could
    // otherwise overwrite the other between the check and the install.
    // Every download gets a file of its own, never reused: what was checked is what gets
    // installed. A new Mosaipy download replaces the previous ones (each is ~40 MB).
    if (self) dir.listFiles()?.filter { it.name.startsWith("mosaipy") && it.name.endsWith(".apk") }?.forEach { it.delete() }
    val file = File(dir, "${if (self) "mosaipy" else "app"}-${System.nanoTime()}.apk")
    try {
      // A stalled download must end: otherwise the app keeps thinking an update is running.
      val client = OkHttpClientProvider.getOkHttpClient().newBuilder()
        .connectTimeout(30, java.util.concurrent.TimeUnit.SECONDS)
        .readTimeout(60, java.util.concurrent.TimeUnit.SECONDS)
        .callTimeout(15, java.util.concurrent.TimeUnit.MINUTES)
        .build()
      client.newCall(Request.Builder().url(url).build()).execute().use { r ->
        if (!r.isSuccessful) return "error: http ${r.code}"
        val body = r.body ?: return "error: empty response"
        body.byteStream().use { input -> file.outputStream().use { output -> input.copyTo(output) } }
      }
    } catch (e: Exception) {
      return "error: ${e.message}"
    }

    val md = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { f ->
      val buf = ByteArray(65536)
      while (true) { val n = f.read(buf); if (n < 0) break; md.update(buf, 0, n) }
    }
    val digest = md.digest().joinToString("") { "%02x".format(it) }
    if (sha256.isNotEmpty() && !digest.equals(sha256, ignoreCase = true)) {
      file.delete()
      return "checksum"
    }
    // A real APK starts with a ZIP entry. Janus (CVE-2017-13156): on Android 5-7 without the
    // December 2017 patch, a DEX glued in front of a signed APK keeps the old signature valid.
    if (!startsWithZip(file)) {
      file.delete()
      return "signature"
    }
    if (self && !sameApp(context, file)) {
      file.delete()
      return "signature"
    }
    // The version inside the file, not the one the server announced: an APK that is not newer
    // than the one installed is not an update. Android would refuse it anyway, but only after
    // the whole install was set up, and a Device Owner would download it again at every check.
    if (self && !newer(context, file)) {
      file.delete()
      return "upToDate"
    }

    if (!self && deviceOwner) remember(context, file)
    // The update ends the process: it isn't a failure, the watchdog doesn't count it. Said
    // only once the install really starts (not when Android first asks for a permission).
    if (deviceOwner) {
      if (self) Watchdog.deliberateExit(context)
      return installSilently(context, file, if (self) context.packageName else null)
    }

    if (Build.VERSION.SDK_INT >= 26 && !context.packageManager.canRequestPackageInstalls()) {
      val i = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
      i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      try { context.startActivity(i) } catch (_: Exception) {}
      return "permission"
    }

    val uri = if (Build.VERSION.SDK_INT >= 24) {
      FileProvider.getUriForFile(context, authority(context), file)
    } else {
      // Before Android 7 the installer reads the file by path: it must be able to read it.
      dir.setExecutable(true, false)
      file.setReadable(true, false)
      Uri.fromFile(file)
    }
    @Suppress("DEPRECATION")
    val i = Intent(Intent.ACTION_INSTALL_PACKAGE).setDataAndType(uri, "application/vnd.android.package-archive")
    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
    // Straight to the system's installer: another app that declares itself an installer must
    // not get the file, or pose as the confirmation screen.
    try {
      @Suppress("DEPRECATION")
      val system = context.packageManager.queryIntentActivities(i, 0).firstOrNull {
        (it.activityInfo.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_SYSTEM) != 0
      }
      // No system installer found: no install, rather than letting any app take the file.
      if (system == null) return "error: no system installer"
      i.setClassName(system.activityInfo.packageName, system.activityInfo.name)
    } catch (e: Throwable) { return "error: ${e.message}" }
    return try {
      context.startActivity(i)
      if (self) Watchdog.deliberateExit(context)
      "confirm"
    } catch (e: Exception) { "error: ${e.message}" }
  }

  // The apps a mini app installed silently (Device Owner) that were not on the tablet before:
  // when the screen leaves its account they go too (removeInstalled), so a tablet handed on
  // to someone else does not keep the previous owner's apps.
  private const val PREFS = "mosaipy.installed"

  private fun remember(context: Context, file: File) {
    try {
      val pkg = context.packageManager.getPackageArchiveInfo(file.path, 0)?.packageName ?: return
      if (pkg == context.packageName) return
      val already = try { context.packageManager.getPackageInfo(pkg, 0); true } catch (_: Exception) { false }
      val p = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      val set = p.getStringSet("packages", emptySet())!!.toMutableSet()
      if (already && pkg !in set) return
      set.add(pkg)
      p.edit().putStringSet("packages", set).commit()
    } catch (_: Exception) {}
  }

  /** Uninstalls the apps installed by mini apps (silently: only as Device Owner). Returns how many. */
  fun removeInstalled(context: Context, deviceOwner: Boolean): Int {
    val p = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val set = p.getStringSet("packages", emptySet())!!
    if (!deviceOwner || set.isEmpty()) return 0
    val app = context.applicationContext
    var n = 0
    for (pkg in set) {
      try {
        val flag = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_IMMUTABLE else 0
        val sender = PendingIntent.getBroadcast(app, pkg.hashCode(), Intent("${app.packageName}.REMOVED").setPackage(app.packageName), flag).intentSender
        app.packageManager.packageInstaller.uninstall(pkg, sender)
        n++
      } catch (_: Exception) {}
    }
    p.edit().remove("packages").commit()
    return n
  }

  /** true if the APK in `file` has a higher versionCode than the app installed. */
  private fun newer(context: Context, file: File): Boolean = try {
    val info = context.packageManager.getPackageArchiveInfo(file.path, 0)
    @Suppress("DEPRECATION")
    val code = info?.let { if (Build.VERSION.SDK_INT >= 28) it.longVersionCode else it.versionCode.toLong() }
    code != null && code > (version(context)["versionCode"] as Double).toLong()
  } catch (_: Throwable) { false }

  private fun startsWithZip(file: File): Boolean = try {
    file.inputStream().use { val b = ByteArray(4); it.read(b) == 4 && b[0] == 0x50.toByte() && b[1] == 0x4b.toByte() && b[2] == 3.toByte() && b[3] == 4.toByte() }
  } catch (_: Exception) { false }

  /**
   * Same package and same signing certificates as the installed app. GET_SIGNING_CERTIFICATES
   * first; Android 9 can answer an archive without its signingInfo, and then the old
   * GET_SIGNATURES (on both, so the two are compared the same way) decides.
   */
  @Suppress("DEPRECATION")
  private fun sameApp(context: Context, file: File): Boolean = try {
    val pm = context.packageManager
    fun legacy(i: android.content.pm.PackageInfo?) = i?.signatures?.map { it.toCharsString() }?.toSet() ?: emptySet()
    var incomingInfo: android.content.pm.PackageInfo? = null
    var incoming = emptySet<String>()
    var installed = emptySet<String>()
    if (Build.VERSION.SDK_INT >= 28) {
      val flag = android.content.pm.PackageManager.GET_SIGNING_CERTIFICATES
      incomingInfo = pm.getPackageArchiveInfo(file.path, flag)
      incoming = incomingInfo?.signingInfo?.apkContentsSigners?.map { it.toCharsString() }?.toSet() ?: emptySet()
      installed = pm.getPackageInfo(context.packageName, flag).signingInfo?.apkContentsSigners?.map { it.toCharsString() }?.toSet() ?: emptySet()
    }
    if (incoming.isEmpty()) {
      val flag = android.content.pm.PackageManager.GET_SIGNATURES
      incomingInfo = pm.getPackageArchiveInfo(file.path, flag)
      incoming = legacy(incomingInfo)
      installed = legacy(pm.getPackageInfo(context.packageName, flag))
    }
    incomingInfo != null && incomingInfo.packageName == context.packageName && incoming.isNotEmpty() && incoming == installed
  } catch (_: Throwable) { false }

  private fun installSilently(context: Context, file: File, onlyPackage: String? = null): String {
    var opened = -1
    return try {
      val app = context.applicationContext
      val action = "${app.packageName}.INSTALLED"
      listenForResult(app, action)
      val pi = app.packageManager.packageInstaller
      val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
      // Mosaipy's own update: the session can only install Mosaipy.
      if (onlyPackage != null) params.setAppPackageName(onlyPackage)
      val id = pi.createSession(params)
      ourSessions.add(id)
      opened = id
      pi.openSession(id).use { session ->
        session.openWrite("mosaipy", 0, file.length()).use { output ->
          file.inputStream().use { it.copyTo(output) }
          session.fsync(output)
        }
        val flag = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
        val result = PendingIntent.getBroadcast(app, id, Intent(action).setPackage(app.packageName), flag)
        session.commit(result.intentSender)
      }
      "installing"
    } catch (e: Exception) {
      if (opened != -1) {
        ourSessions.remove(opened)
        try { context.packageManager.packageInstaller.abandonSession(opened) } catch (_: Throwable) {}
      }
      "error: ${e.message}"
    }
  }

  private var receiver: BroadcastReceiver? = null
  /** The install sessions this app opened: answers about any other one are ignored. */
  private val ourSessions = java.util.Collections.synchronizedSet(mutableSetOf<Int>())

  /**
   * The session's answer. Silent installs are not granted everywhere (Android 5 still asks the
   * user even for a Device Owner): on STATUS_PENDING_USER_ACTION the system's confirmation
   * screen is opened, and its package is allowed in lock task first, or the locked kiosk would
   * hide it. Without this the session waited forever and the tablet never updated.
   */
  private fun listenForResult(app: Context, action: String) {
    if (receiver != null) return
    val rv = object : BroadcastReceiver() {
      override fun onReceive(c: Context, intent: Intent) {
        val sid = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -2)
        if (sid !in ourSessions) return
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        if (status != PackageInstaller.STATUS_PENDING_USER_ACTION) {
          android.util.Log.w("Mosaipy", "update: status $status ${intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: ""}")
          ourSessions.remove(sid)
          // Another install still waiting keeps the installer allowed until it ends too.
          if (ourSessions.isNotEmpty()) return
          // Done (installed or failed): the system installer leaves the kiosk's allowed apps.
          try {
            val dpm = c.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
            if (dpm.isDeviceOwnerApp(c.packageName)) dpm.setLockTaskPackages(KioskAdmin.component(c), arrayOf(c.packageName))
          } catch (_: Throwable) {}
          return
        }
        @Suppress("DEPRECATION")
        val confirm = (if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java) else intent.getParcelableExtra(Intent.EXTRA_INTENT)) ?: return
        // Only the system's own confirmation screen, and with no access to our files.
        val installer = confirm.resolveActivity(c.packageManager)?.packageName ?: return
        val system = try {
          (c.packageManager.getApplicationInfo(installer, 0).flags and android.content.pm.ApplicationInfo.FLAG_SYSTEM) != 0
        } catch (_: Throwable) { false }
        if (!system) return
        confirm.flags = confirm.flags and (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
          Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or Intent.FLAG_GRANT_PREFIX_URI_PERMISSION).inv()
        try {
          val dpm = c.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
          if (dpm.isDeviceOwnerApp(c.packageName)) {
            dpm.setLockTaskPackages(KioskAdmin.component(c), arrayOf(c.packageName, installer))
          }
        } catch (_: Throwable) {}
        confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try { c.startActivity(confirm) } catch (e: Exception) { android.util.Log.w("Mosaipy", "update: ${e.message}") }
      }
    }
    val filter = IntentFilter(action)
    // Other apps can't fake an install result: from Android 13 the receiver is not exported;
    // before, it only accepts broadcasts from holders of a signature permission (this app).
    if (Build.VERSION.SDK_INT >= 33) app.registerReceiver(rv, filter, Context.RECEIVER_NOT_EXPORTED)
    else app.registerReceiver(rv, filter, "${app.packageName}.permission.INSTALL_RESULT", null)
    receiver = rv
  }
}
