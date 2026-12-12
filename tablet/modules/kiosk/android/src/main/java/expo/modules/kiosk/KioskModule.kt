package expo.modules.kiosk

import android.app.Activity
import android.app.ActivityManager
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.view.WindowManager
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.Promise

// The kiosk: what a React Native app cannot do on its own.
//
// Two levels of control over the tablet:
//   - standard: default launcher + full screen + always on + reopening at boot. Locking
//     (startLockTask) here is Android's "app pinning", which asks for confirmation once.
//   - Device Owner (set with adb on a freshly reset tablet): locking is silent, the status
//     bar and the lock screen go away.
class KioskModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw IllegalStateException("no context")

  private val activity: Activity?
    get() = appContext.currentActivity

  private val dpm: DevicePolicyManager
    get() = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager

  private val admin: ComponentName
    get() = KioskAdmin.component(context)

  private fun isDeviceOwner() = dpm.isDeviceOwnerApp(context.packageName)

  // From Android 10 the RoleManager is asked. The old way (resolveActivity on the HOME
  // intent) lies from Android 11: without <queries> an app can't see the other launchers,
  // and resolving finds only itself, so it thinks it is Home even when it isn't.
  private fun isDefaultLauncher(): Boolean {
    if (Build.VERSION.SDK_INT >= 29) {
      val rm = context.getSystemService(android.app.role.RoleManager::class.java)
      return rm?.isRoleHeld(android.app.role.RoleManager.ROLE_HOME) == true
    }
    val home = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
    val who = context.packageManager.resolveActivity(home, android.content.pm.PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo?.packageName
    return who == context.packageName
  }

  private fun isLocked(): Boolean {
    val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
    @Suppress("DEPRECATION")
    return if (Build.VERSION.SDK_INT >= 23) am.lockTaskModeState != ActivityManager.LOCK_TASK_MODE_NONE else am.isInLockTaskMode
  }

  private fun wifiPrefs() = context.getSharedPreferences("mosaipy.kiosk", Context.MODE_PRIVATE)

  /** The Wi-Fi window (openWifi) is over: what it blocked is allowed again. */
  private fun closeWifiWindow() {
    if (!wifiPrefs().getBoolean("open", false)) return
    for (r in WIFI_RESTRICTIONS) try { dpm.clearUserRestriction(admin, r) } catch (_: Exception) {}
    wifiPrefs().edit().remove("open").remove("token").commit()
  }

  private fun open(intent: Intent): Boolean {
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    return try { context.startActivity(intent); true } catch (_: Exception) { false }
  }

  /**
   * Opens the first page the tablet really has. Cheap tablets (Chinese ROMs on Android
   * 5-6) often lack the "standard" settings pages: startActivity fails, and the error used
   * to vanish silently: you tapped "Allow" and nothing happened. Returns true if a page
   * opened, so JS knows what to say.
   */
  private fun openFirst(vararg intents: Intent): Boolean {
    val pm = context.packageManager
    for (i in intents) {
      if (i.resolveActivity(pm) != null && open(i)) return true
    }
    return false
  }

  private fun appDetails() = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))

  /** The overlay permission is needed only from Android 10: before, reopening at boot is free. */
  private fun overlayNeeded() = Build.VERSION.SDK_INT >= 29
  /** Battery optimisation (Doze) exists from Android 6. */
  private fun batteryNeeded() = Build.VERSION.SDK_INT >= 23

  /**
   * Slow work runs on Bridge.worker threads, never on Expo's single async-function queue:
   * there a mini app that waits (a stream, a printer, a socket) would also stop the
   * heartbeat to the server, and the tablet could no longer be controlled.
   */
  private fun work(p: Promise, f: () -> Any?) {
    Bridge.worker.execute {
      try { p.resolve(f()) } catch (e: Throwable) { p.reject("ERR_MOSAIPY", "${e.javaClass.simpleName}: ${e.message ?: ""}", e) }
    }
  }

  private fun activityEvent(event: String, extra: org.json.JSONObject.() -> Unit = {}) {
    try { Bridge.emit(org.json.JSONObject().put("type", "activity").put("event", event).apply(extra)) } catch (_: Throwable) {}
  }

  override fun definition() = ModuleDefinition {
    Name("MosaipyKiosk")

    // A single event for everything coming from Android (bridge listeners, broadcasts,
    // sensors, audio, speech): {"json": "..."}; the "type" field says what it is.
    Events("onEvent")

    OnCreate {
      val send: (org.json.JSONObject) -> Unit = { j ->
        try { sendEvent("onEvent", android.os.Bundle().apply { putString("json", j.toString()) }) } catch (_: Exception) {}
      }
      Bridge.context = { appContext.reactContext }
      appContext.reactContext?.let { OpenNetwork.load(it) }
      Bridge.activity = { appContext.currentActivity }
      Bridge.react = { appContext.reactContext }
      Bridge.emit = send
      Device.emit = send
      OpenNetwork.emit = send
      appContext.reactContext?.applicationContext?.let { Watchdog.start(it) }
      appContext.reactContext?.applicationContext?.let { c -> Thread { Updates.cleanup(c) }.start() }
    }

    OnDestroy {
      Bridge.emit = {}
      Device.emit = {}
      OpenNetwork.emit = {}
    }

    // The activity lifecycle as {type:"activity", event} events: the results of
    // startActivityForResult (made through the bridge), new intents (NFC, USB attached,
    // links), foreground / background.
    OnActivityResult { _, r ->
      activityEvent("result") {
        put("requestCode", r.requestCode); put("resultCode", r.resultCode)
        r.data?.let { put("intent", Bridge.encode(it)); put("data", it.dataString ?: org.json.JSONObject.NULL) }
      }
    }
    OnNewIntent { i ->
      activityEvent("intent") { put("action", i.action ?: ""); put("data", i.dataString ?: org.json.JSONObject.NULL); put("intent", Bridge.encode(i)) }
    }
    OnActivityEntersForeground { Watchdog.foreground(true); activityEvent("foreground") }
    OnActivityEntersBackground { Watchdog.foreground(false); activityEvent("background") }

    /** JS is alive (App.tsx says so every few seconds): see Watchdog.kt. */
    Function("alive") { Watchdog.alive(); true }
    /** Physical keys as {type:"key"} events; `consume` = codes not to pass on to Android. */
    Function("keys") { enabled: Boolean, consume: List<Int> -> Keys.set(activity, enabled, consume) }
    /** Milliseconds of safe mode left after repeated restarts (0 = normal). */
    Function("safeModeMs") { Watchdog.safeModeMs(context) }
    /** The accessibility service: which of {keys, events} to forward; returns whether it is enabled. */
    Function("accessibility") { keys: Boolean, events: Boolean ->
      MosaipyAccessibilityService.keys = keys; MosaipyAccessibilityService.events = events
      MosaipyAccessibilityService.instance != null
    }

    // ---------------------------------------------------------------- the native bridge
    // Everything in JSON: the contract with mini apps does not depend on the Expo version.

    /** The bridge to Android (reflection): on the JS thread, for quick things. */
    Function("java") { request: String -> Bridge.run(request, false, fromJs = true) }
    /** The bridge off the JS thread (network, files, slow things); with "ui": true on the main thread. */
    AsyncFunction("javaAsync") { request: String, p: Promise -> work(p) { Bridge.run(request, false) } }
    AsyncFunction("javaUi") { request: String, p: Promise -> work(p) { Bridge.run(request, true) } }

    AsyncFunction("http") { json: String, p: Promise -> work(p) { OpenNetwork.http(json) } }
    AsyncFunction("udp") { json: String, p: Promise -> work(p) { OpenNetwork.udp(context, json) } }
    AsyncFunction("tcpExchange") { json: String, p: Promise -> work(p) { OpenNetwork.tcp(json) } }
    Function("wifi") { OpenNetwork.wifi(context) }

    Function("volume") { stream: String, level: Double -> Device.volume(context, stream, level) }
    Function("play") { source: String, options: String -> Device.play(context, source, options) }
    Function("stopAudio") { id: Int -> Device.stop(id) }
    Function("speakWith") { text: String, options: String -> Device.speak(context, text, options) }
    Function("stopSpeaking") { Device.stopSpeaking() }
    Function("voiceLanguages") { Device.voiceLanguages() }
    AsyncFunction("microphone") { ms: Int, p: Promise -> work(p) { Device.microphone(ms) } }

    Function("brightness") { v: Double -> Device.brightness(activity, v) }
    Function("keepScreenOn") { on: Boolean -> Device.keepScreenOn(activity, on) }
    Function("screenOn") { Device.screenOn(context, activity) }
    Function("screenOff") { Device.screenOff(context, activity, admin) }
    Function("rebootDevice") { Device.rebootDevice(context, admin) }

    Function("sensors") { Device.sensors(context) }
    Function("listenSensor") { type: Int, everyMs: Int -> Device.listenSensor(context, type, everyMs) }
    Function("stopSensor") { id: Int -> Device.stopSensor(context, id) }

    Function("permissions") { names: List<String> -> Device.permissions(context, names) }
    Function("requestPermissions") { names: List<String> -> Device.requestPermissions(activity, names) }

    Function("openIntent") { json: String -> Device.open(context, activity, json) }
    Function("sendBroadcast") { json: String -> Device.broadcast(context, json) }
    Function("apps") { Device.apps(context) }
    AsyncFunction("shell") { command: List<String>, ms: Int, p: Promise -> work(p) { Device.shell(command, ms) } }

    Function("filesDir") { Device.filesDir(context).path }
    Function("filePath") { name: String -> Device.path(context, name) }
    AsyncFunction("download") { url: String, name: String, sha256: String, p: Promise -> work(p) { Device.download(context, url, name, sha256) } }
    AsyncFunction("readFile") { name: String, base64: Boolean, p: Promise -> work(p) { Device.read(context, name, base64) } }
    AsyncFunction("writeFile") { name: String, data: String, base64: Boolean, append: Boolean, p: Promise -> work(p) { Device.write(context, name, data, base64, append) } }
    Function("listFiles") { sub: String -> Device.list(context, sub) }
    Function("removeFile") { name: String -> Device.remove(context, name) }
    Function("storageSpace") { Device.space(context) }

    // ---------------------------------------------------------------- lifecycle, cleanup
    /**
     * Full cleanup between one mini app and the next: handles, listeners, receivers,
     * streams, sounds, speech, sensors, websockets, brightness. The app calls it on every change.
     */
    Function("reset") {
      Bridge.reset()
      Device.reset(context, activity)
      OpenNetwork.reset()
      MosaipyService.command(context, "")
      Device.keepScreenOn(activity, true)
      MosaipyAccessibilityService.keys = false; MosaipyAccessibilityService.events = false
      Keys.set(activity, false, emptyList())
      true
    }

    /** WebSocket with the app's HTTP client (modern roots on Android 5 too): {type:"ws"} events. */
    Function("ws") { json: String -> OpenNetwork.ws(json) }
    Function("wsSend") { id: Int, data: String, base64: Boolean -> OpenNetwork.wsSend(id, data, base64) }
    Function("wsClose") { id: Int, code: Int, reason: String -> OpenNetwork.wsClose(id, code, reason) }

    /**
     * The foreground service (persistent notification): keeps the process alive even with
     * the screen off or another app in front. {title, text, types: ["media", "device",
     * "location", "camera", "microphone", "projection"]}; empty json = stop.
     */
    Function("foregroundService") { json: String -> MosaipyService.command(context, json) }

    /** A video <Video name="...">: status, position, duration, seek, pause, speed. */
    AsyncFunction("videoCommand") { name: String, json: String, p: Promise -> work(p) { VideoView.command(name, json) } }

    Function("status") {
      val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
      // canDrawOverlays and isIgnoringBatteryOptimizations don't exist before Android 6:
      // calling them on Android 5 breaks the whole status.
      mapOf(
        "deviceOwner" to isDeviceOwner(),
        "defaultLauncher" to isDefaultLauncher(),
        "overlayNeeded" to overlayNeeded(),
        "overlay" to (Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(context)),
        "batteryNeeded" to batteryNeeded(),
        "batteryExempt" to (Build.VERSION.SDK_INT < 23 || pm.isIgnoringBatteryOptimizations(context.packageName)),
        "locked" to isLocked(),
        "android" to Build.VERSION.SDK_INT,
      )
    }

    Function("fullScreen") {
      val a = activity ?: return@Function false
      a.runOnUiThread {
        a.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (Build.VERSION.SDK_INT >= 27) {
          a.setShowWhenLocked(true)
          a.setTurnScreenOn(true)
        }
        WindowCompat.setDecorFitsSystemWindows(a.window, false)
        val c = WindowInsetsControllerCompat(a.window, a.window.decorView)
        c.hide(WindowInsetsCompat.Type.systemBars())
        c.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      }
      true
    }

    Function("lock") {
      val a = activity ?: return@Function false
      if (isDeviceOwner()) {
        dpm.setLockTaskPackages(admin, arrayOf(context.packageName))
        // Back from the Wi-Fi settings: the settings app has left the lock task above, and
        // what was blocked only for that window is allowed again.
        closeWifiWindow()
        // What gets someone holding the tablet out of the kiosk: safe mode (which also turns
        // ADB and developer options on), debugging, user CA certificates (on Android 5-6 the
        // app trusts them, so a "server" could be impersonated), other users, USB files.
        // Factory reset stays allowed: it is how a tablet goes to a new owner.
        for (r in KIOSK_RESTRICTIONS) try { dpm.addUserRestriction(admin, r) } catch (_: Exception) {}
        // setKeyguardDisabled and setStatusBarDisabled exist from Android 6.
        if (Build.VERSION.SDK_INT >= 23) {
          try { dpm.setKeyguardDisabled(admin, true) } catch (_: Exception) {}
          try { dpm.setStatusBarDisabled(admin, true) } catch (_: Exception) {}
        }
        if (Build.VERSION.SDK_INT >= 28) {
          dpm.setLockTaskFeatures(admin, DevicePolicyManager.LOCK_TASK_FEATURE_NONE)
        }
      }
      a.runOnUiThread { try { a.startLockTask() } catch (_: Exception) {} }
      true
    }

    Function("unlock") {
      val a = activity ?: return@Function false
      if (isDeviceOwner()) {
        closeWifiWindow()
        for (r in KIOSK_RESTRICTIONS) try { dpm.clearUserRestriction(admin, r) } catch (_: Exception) {}
        if (Build.VERSION.SDK_INT >= 23) {
          try { dpm.setStatusBarDisabled(admin, false) } catch (_: Exception) {}
          try { dpm.setKeyguardDisabled(admin, false) } catch (_: Exception) {}
        }
      }
      a.runOnUiThread { try { a.stopLockTask() } catch (_: Exception) {} }
      true
    }

    Function("requestOverlay") {
      if (Build.VERSION.SDK_INT < 23) return@Function true
      openFirst(
        Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${context.packageName}")),
        Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION),
        appDetails(),
      )
    }

    Function("requestBatteryExemption") {
      if (Build.VERSION.SDK_INT < 23) return@Function true
      openFirst(
        Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}")),
        Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
        appDetails(),
      )
    }

    Function("openAppSettings") {
      openFirst(appDetails(), Intent(Settings.ACTION_SETTINGS))
    }

    // From Android 10 the Home role is requested directly: a dialog with "Mosaipy" already
    // proposed. Before, the settings page where the Home app is chosen.
    Function("chooseLauncher") {
      val a = activity
      if (Build.VERSION.SDK_INT >= 29 && a != null) {
        val rm = context.getSystemService(android.app.role.RoleManager::class.java)
        if (rm != null && rm.isRoleAvailable(android.app.role.RoleManager.ROLE_HOME) && !rm.isRoleHeld(android.app.role.RoleManager.ROLE_HOME)) {
          a.runOnUiThread { try { a.startActivityForResult(rm.createRequestRoleIntent(android.app.role.RoleManager.ROLE_HOME), 4242) } catch (_: Exception) { open(Intent(Settings.ACTION_HOME_SETTINGS)) } }
          return@Function true
        }
      }
      // Before Android 10, the way that works on every tablet: press "Home" virtually.
      // With no Home chosen, Android asks "Which app?" with "Always". The Home settings page
      // comes after: many cheap tablets don't have it.
      val home = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
      openFirst(home, Intent(Settings.ACTION_HOME_SETTINGS), Intent(Settings.ACTION_SETTINGS))
    }

    Function("openSettings") {
      open(Intent(Settings.ACTION_SETTINGS))
    }

    // A screen not paired and without network: the Wi-Fi only.
    // Where the app may add networks itself (Device Owner, or Android before 10), it does,
    // from its own screen (wifiScan / wifiConnect): Android's settings would let whoever is in
    // front of the tablet set a screen lock, another Home app or the date. Elsewhere there is
    // no real kiosk to keep (screen pinning only), and the settings open out of it.
    Function("wifiCanConfigure") { WifiSetup.canConfigure(isDeviceOwner()) }
    AsyncFunction("wifiScan") { p: Promise ->
      work(p) {
        if (!WifiSetup.canConfigure(isDeviceOwner())) return@work emptyList<Any>()
        // Android lists networks only to an app with the location permission, and (from 9)
        // with location on. A Device Owner gives itself both, if the setup was skipped.
        if (isDeviceOwner()) {
          if (Build.VERSION.SDK_INT >= 23) try {
            dpm.setPermissionGrantState(admin, context.packageName, android.Manifest.permission.ACCESS_FINE_LOCATION, DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED)
          } catch (_: Throwable) {}
          if (Build.VERSION.SDK_INT >= 30) try { dpm.setLocationEnabled(admin, true) } catch (_: Throwable) {}
        }
        WifiSetup.scan(context)
      }
    }
    AsyncFunction("wifiConnect") { ssid: String, password: String, security: String, p: Promise ->
      work(p) {
        if (!WifiSetup.canConfigure(isDeviceOwner())) mapOf("ok" to false, "error" to "not allowed on this tablet")
        else WifiSetup.connect(context, ssid, password, security)
      }
    }
    Function("wifiCurrent") { WifiSetup.current(context) }
    Function("openWifi") {
      val a = activity ?: return@Function false
      if (isDeviceOwner()) return@Function false
      val pm = context.packageManager
      val choices = if (Build.VERSION.SDK_INT >= 29) listOf(Intent(Settings.Panel.ACTION_WIFI), Intent(Settings.ACTION_WIFI_SETTINGS))
        else listOf(Intent(Settings.ACTION_WIFI_SETTINGS), Intent(Settings.ACTION_WIRELESS_SETTINGS))
      val target = choices.firstOrNull { it.resolveActivity(pm) != null } ?: return@Function false
      a.runOnUiThread { try { a.stopLockTask() } catch (_: Exception) {} }
      open(target)
    }

    // A clock someone near the tablet can't move: time since boot, and which boot this is.
    // For the 30 minutes after the setup (the wall clock follows the network: a fake time
    // server would reopen them).
    Function("bootClock") {
      val boot = try { java.io.File("/proc/sys/kernel/random/boot_id").readText().trim() } catch (_: Throwable) { "" }
        .ifEmpty { if (Build.VERSION.SDK_INT >= 24) try { Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT).toString() } catch (_: Throwable) { "" } else "" }
      mapOf("elapsed" to android.os.SystemClock.elapsedRealtime().toDouble(), "boot" to boot)
    }

    Function("version") {
      Updates.version(context)
    }

    /** true if this app may open Android's installer (or needs nothing: Device Owner, Android < 8). */
    Function("canInstallPackages") {
      isDeviceOwner() || Build.VERSION.SDK_INT < 26 || context.packageManager.canRequestPackageInstalls()
    }

    // Runs off the main thread: it downloads 25-40 MB.
    AsyncFunction("installUpdate") { url: String, sha256: String, p: Promise -> work(p) { Updates.install(context, url, sha256, isDeviceOwner()) } }
    /** Another app (for mini apps): with Android's confirmation, or silently as Device Owner with sha256. */
    AsyncFunction("installApk") { url: String, sha256: String, p: Promise -> work(p) { Updates.install(context, url, sha256, isDeviceOwner(), self = false) } }
    /** When the screen leaves its account: the apps mini apps installed silently go too. */
    Function("removeInstalledApps") { Updates.removeInstalled(context, isDeviceOwner()) }
    /**
     * What a mini app may have changed as Device Owner and that would outlive its owner: CA
     * certificates it installed, a global proxy, apps allowed in the kiosk. Not everything can
     * be undone this way (a permission granted to another app, say): to hand a tablet over,
     * a factory reset is the only complete wipe.
     */
    Function("resetDevicePolicies") { Wipe.resetDevicePolicies(context) }
    /**
     * The tablet leaves its account (or changes server): the wipe is marked as due and the app
     * restarts; it happens at the next start, before any mini app runs (Wipe.kt). `next`: the
     * server afterwards, "" for the default one, null to keep the current one.
     */
    Function("wipe") { next: String?, keepPublisher: Boolean? -> Wipe.request(context, next, keepPublisher == true); true }
    /**
     * What a mini app may have left behind outside the app's own storage: the WebViews'
     * cookies and web storage, and the caches (downloads, dex files loaded with loadDex).
     * Called when the screen leaves its account or changes server, before the restart.
     */
    Function("wipeWebData") {
      try {
        android.os.Handler(android.os.Looper.getMainLooper()).post {
          try {
            android.webkit.CookieManager.getInstance().removeAllCookies(null)
            android.webkit.CookieManager.getInstance().flush()
            android.webkit.WebStorage.getInstance().deleteAllData()
          } catch (_: Throwable) {}
        }
      } catch (_: Throwable) {}
      for (dir in listOfNotNull(context.cacheDir, if (Build.VERSION.SDK_INT >= 21) context.codeCacheDir else null)) {
        try { dir.listFiles()?.forEach { it.deleteRecursively() } } catch (_: Throwable) {}
      }
      true
    }

    AsyncFunction("tcp") { host: String, port: Int, ms: Int, p: Promise -> work(p) { Network.tcp(host, port, ms) } }

    AsyncFunction("rtsp") { host: String, port: Int, path: String, ms: Int, p: Promise -> work(p) { Network.rtsp(host, port, path, ms) } }

    // The video player for mini apps (<Video>): any source, the tablet's camera included.
    View(VideoView::class) {
      Events("onStatus", "onMotion", "onSnapshot")
      Prop("url") { view: VideoView, url: String? -> view.setUrl(url) }
      Prop("fill") { view: VideoView, on: Boolean -> view.setFill(on) }
      Prop("circle") { view: VideoView, on: Boolean -> view.setCircle(on) }
      Prop("motion") { view: VideoView, on: Boolean -> view.setMotion(on) }
      Prop("follow") { view: VideoView, on: Boolean -> view.setFollow(on) }
      Prop("threshold") { view: VideoView, v: Double -> view.setThreshold(v) }
      Prop("snapshot") { view: VideoView, n: Double -> view.setSnapshot(n) }
      Prop("audio") { view: VideoView, on: Boolean -> view.setAudio(on) }
      Prop("volume") { view: VideoView, v: Double -> view.setVolume(v) }
      Prop("loop") { view: VideoView, on: Boolean -> view.setLoop(on) }
      Prop("paused") { view: VideoView, on: Boolean -> view.setPaused(on) }
      Prop("params") { view: VideoView, json: String? -> view.setParams(json) }
      Prop("zoom") { view: VideoView, json: String? -> view.setZoom(json) }
      Prop("seekTo") { view: VideoView, ms: Double -> if (ms >= 0) view.seekTo(ms) }
      Prop("name") { view: VideoView, name: String? -> view.setName(name) }
    }

    Function("arp") {
      Network.arp()
    }

    Function("localAddresses") {
      Network.localAddresses()
    }

    AsyncFunction("scan") { prefix: String, ports: List<Int>, ms: Int, p: Promise -> work(p) { Network.scan(prefix, ports, ms) } }

    AsyncFunction("rtspProbe") { host: String, port: Int, path: String, user: String, passwords: List<String>, ms: Int, p: Promise -> work(p) { Network.rtspProbe(host, port, path, user, passwords, ms) } }

    /**
     * An alarm sound without an audio file: ToneGenerator on the alarm stream, with the
     * volume raised to at least 80%. type: "alarm" (siren), "alert" (two beeps), "beep".
     */
    Function("tone") { type: String, ms: Int ->
      Sound.tone(context, type, ms)
    }

    /** Speaks a text (the tablet's text-to-speech), on the alarm stream. */
    Function("speak") { text: String, language: String ->
      Sound.speak(context, text, language)
    }

    /** SOAP signed with WS-Security (ONVIF cameras that require it). Most cameras need just network.http. */
    AsyncFunction("onvif") { url: String, user: String, password: String, body: String, ms: Int, p: Promise -> work(p) { Onvif.call(url, user, password, body, ms) } }

    /** The command to become Device Owner, to show on screen: nothing to open on the tablet. */
    Function("deviceOwnerCommand") {
      "adb shell dpm set-device-owner ${context.packageName}/${KioskAdmin.componentClassName}"
    }

    Function("restart") {
      val intent = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return@Function false
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
      Watchdog.deliberateExit(context)
      context.startActivity(intent)
      Runtime.getRuntime().exit(0)
      true
    }
  }
}

/**
 * What an earlier way of opening the Wi-Fi settings blocked while they were open (installs,
 * VPNs, accounts). Nothing sets them any more; closeWifiWindow still lifts them if a tablet
 * was updated with that window open, or installs would stay blocked.
 */
private val WIFI_RESTRICTIONS = listOf("no_install_apps", "no_install_unknown_sources", "no_config_vpn", "no_modify_accounts")

/** The user restrictions the kiosk sets as Device Owner (names, so old Android just ignores the newer ones). */
internal val KIOSK_RESTRICTIONS = listOf(
  "no_safe_boot",
  "no_debugging_features",
  "no_config_credentials",
  "no_add_user",
  "no_usb_file_transfer",
  "no_physical_media",
)
