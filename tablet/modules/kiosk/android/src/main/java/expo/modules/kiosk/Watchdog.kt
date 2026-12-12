package expo.modules.kiosk

import android.app.ActivityManager
import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings

/**
 * The watchdog: the screen must come back on its own, whatever a mini app does.
 *
 * - JS stuck: JS says "alive" every 5 seconds. If it doesn't for [LIMIT_MS] while the app
 *   is really in front (see [inFront]: in the background React Native stops its timers),
 *   the app reopens.
 * - JS starved: if in the last [SLOW_WINDOW_MS] in front fewer than [MIN_ALIVE] "alive"
 *   arrived (36 would arrive: thousands of timers, an endless computation in chunks, memory
 *   going in and out of swap), it counts as stuck. A quick "alive" now and then isn't enough.
 * - Memory: if the process holds more than [RAM_SHARE] of the tablet's RAM for a minute, the
 *   tablet is already struggling (swap, other apps freezing): it reopens clean.
 * - Process dead (out of memory, a native crash): while the app is in front, the system
 *   holds an alarm that reopens it in [BACKUP_MS]. The watchdog thread keeps pushing it
 *   forward (native: it runs even with JS starved), so it fires only if the process is
 *   gone. Going to the background removes it.
 * - Safe mode: every reopening and every death while the app was in front counts; 3 in 10
 *   minutes and at the next start the running mini app stays stopped for 10 minutes (the
 *   account sees it in the heartbeat and can assign another one). If it happens again within
 *   an hour of the end, twice as long each time, up to [MAX_SAFE_LEVEL] doublings (5h20m).
 */
object Watchdog {
  private const val LIMIT_MS = 90_000L
  private const val SLOW_WINDOW_MS = 180_000L
  private const val MIN_ALIVE = 6
  private const val RAM_SHARE = 0.6
  private const val BACKUP_MS = 120_000L
  private const val DELIBERATE_MS = 300_000L

  // Stored state. The preference file and key names must not change: the restart count, the
  // safe-mode deadline and the "deliberate exit" mark of an update must survive the update.
  private const val PREFS = "mosaipy.watchdog"
  private const val KEY_LAST_ALIVE = "lastAliveAt"
  private const val KEY_IN_FRONT = "inFront"
  private const val KEY_DELIBERATE_AT = "deliberateExitAt"
  private const val KEY_BOOT_COUNT = "bootCount"
  private const val KEY_BOOTED_AT = "bootedAt"
  private const val KEY_RESTARTS = "restarts"
  private const val KEY_SAFE_UNTIL = "safeUntil"
  private const val KEY_SAFE_LEVEL = "safeLevel"
  private const val SAFE_MS = 600_000L
  private const val MAX_SAFE_LEVEL = 5

  private val lock = Any()
  @Volatile private var last = SystemClock.elapsedRealtime()
  // The times of the latest "alive" calls (at most [SLOW_WINDOW_MS] back).
  private val alives = ArrayDeque<Long>()
  @Volatile private var inFrontSince = 0L
  @Volatile private var heavySince = 0L
  // Told by Android (OnActivityEntersBackground): in the background until it comes back.
  @Volatile private var behind = false
  @Volatile private var running = false
  @Volatile private var lastBackup = 0L
  @Volatile private var lastSaved = 0L
  @Volatile var context: Context? = null

  private fun prefs(c: Context) = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  /**
   * Really in front: not sent behind, process in the foreground (a dialog of another app on
   * top, such as permissions or the "open with" of a USB stick, lowers it to "visible", and
   * with the activity paused React Native stops the timers) and screen on.
   */
  private fun inFront(): Boolean {
    if (behind) return false
    val c = context ?: return false
    return try {
      val info = ActivityManager.RunningAppProcessInfo()
      ActivityManager.getMyMemoryState(info)
      val pm = c.getSystemService(Context.POWER_SERVICE) as PowerManager
      val screenOn = if (Build.VERSION.SDK_INT >= 20) pm.isInteractive else @Suppress("DEPRECATION") pm.isScreenOn
      info.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND && screenOn
    } catch (_: Throwable) { false }
  }

  /** A number that changes at every tablet boot (or null if Android doesn't provide it). */
  private fun bootCount(c: Context): Int? =
    if (Build.VERSION.SDK_INT >= 24) try { Settings.Global.getInt(c.contentResolver, "boot_count") } catch (_: Throwable) { null } else null

  /**
   * At process start: if the previous one died while in front (in the same tablet boot,
   * shortly after the last "alive"), and not because of a deliberate exit or one of our
   * reopenings already counted, it counts as a restart.
   */
  fun start(c: Context) {
    context = c
    startThread()
    try {
      val p = prefs(c)
      val aliveAt = p.getLong(KEY_LAST_ALIVE, -1L)
      val wasInFront = p.getBoolean(KEY_IN_FRONT, false)
      val deliberateAt = p.getLong(KEY_DELIBERATE_AT, -1L)
      val bootBefore = p.getInt(KEY_BOOT_COUNT, -1)
      val wallBefore = p.getLong(KEY_BOOTED_AT, -1L)
      val now = SystemClock.elapsedRealtime()
      val bootNow = bootCount(c)
      // Without boot_count (Android < 7): the boot time, derived from the wall clock.
      val wallNow = System.currentTimeMillis() - now
      p.edit().remove(KEY_DELIBERATE_AT).putLong(KEY_LAST_ALIVE, -1L).putInt(KEY_BOOT_COUNT, bootNow ?: -1).putLong(KEY_BOOTED_AT, wallNow).apply()
      val sameBoot = if (bootNow != null && bootBefore >= 0) bootNow == bootBefore
        else aliveAt in 0..now && wallBefore > 0 && Math.abs(wallNow - wallBefore) < 60_000L
      val deliberate = deliberateAt in 0..now && now - deliberateAt < DELIBERATE_MS
      if (sameBoot && !deliberate && wasInFront && aliveAt in 0..now && now - aliveAt < 180_000L) count(c)
    } catch (_: Throwable) {}
  }

  /** An exit that isn't a failure (restart requested by the account, update): valid for 5 minutes. */
  /** A wipe starts the tablet afresh: no safe mode carried over from the previous owner's mini app. */
  fun clearSafeMode(c: Context) {
    prefs(c).edit().remove(KEY_SAFE_UNTIL).remove(KEY_SAFE_LEVEL).remove(KEY_RESTARTS).commit()
  }

  fun deliberateExit(c: Context) {
    backup(false)
    try { prefs(c).edit().putLong(KEY_DELIBERATE_AT, SystemClock.elapsedRealtime()).commit() } catch (_: Throwable) {}
  }

  fun alive() {
    synchronized(lock) {
      val now = SystemClock.elapsedRealtime()
      last = now
      alives.addLast(now)
      while (alives.isNotEmpty() && now - alives.first() > SLOW_WINDOW_MS) alives.removeFirst()
      startThread()
      val front = inFront()
      if (now - lastSaved > 15_000L) {
        lastSaved = now
        try { context?.let { prefs(it).edit().putLong(KEY_LAST_ALIVE, now).putBoolean(KEY_IN_FRONT, front).apply() } } catch (_: Throwable) {}
      }
    }
  }

  fun foreground(on: Boolean) {
    synchronized(lock) {
      behind = !on
      last = SystemClock.elapsedRealtime()
      inFrontSince = 0L
      alives.clear()
      lastBackup = 0L
      if (!on) backup(false)
      try { context?.let { prefs(it).edit().putBoolean(KEY_IN_FRONT, on).apply() } } catch (_: Throwable) {}
    }
  }

  @Synchronized private fun startThread() {
    if (running) return
    running = true
    val t = Thread({
      while (true) {
        try { Thread.sleep(10_000) } catch (_: InterruptedException) {}
        try { tick() } catch (_: Throwable) {}
      }
    }, "mosaipy-watchdog")
    t.isDaemon = true
    t.start()
  }

  /** One watchdog round, every 10 seconds, on its own thread. */
  private fun tick() {
    val front = inFront()
    val now = SystemClock.elapsedRealtime()
    var slow = false
    synchronized(lock) {
      if (!front) {
        inFrontSince = 0L
        if (lastBackup != 0L) { lastBackup = 0L; backup(false) }
        return
      }
      // Just back in front (screen on again, dialog closed): start from zero.
      if (inFrontSince == 0L) { inFrontSince = now; last = now; alives.clear(); heavySince = 0L }
      if (now - lastBackup > 20_000L) { lastBackup = now; backup(true) }
      while (alives.isNotEmpty() && now - alives.first() > SLOW_WINDOW_MS) alives.removeFirst()
      slow = now - inFrontSince > SLOW_WINDOW_MS && alives.size < MIN_ALIVE
    }
    val stuck = now - last > LIMIT_MS
    if (stuck || slow || heavy(now)) reopen()
  }

  /** true if the process has held more than [RAM_SHARE] of the tablet's RAM for a minute. */
  private fun heavy(now: Long): Boolean {
    val c = context ?: return false
    return try {
      val am = c.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
      val mi = ActivityManager.MemoryInfo().also { am.getMemoryInfo(it) }
      val pssKb = android.os.Debug.getPss()
      if (mi.totalMem > 0 && pssKb * 1024.0 > mi.totalMem * RAM_SHARE) {
        if (heavySince == 0L) heavySince = now
        now - heavySince > 60_000L
      } else { heavySince = 0L; false }
    } catch (_: Throwable) { false }
  }

  private fun count(c: Context) {
    val p = prefs(c)
    val now = System.currentTimeMillis()
    val recent = (p.getString(KEY_RESTARTS, "") ?: "").split(',').mapNotNull { it.toLongOrNull() }.filter { now - it in 0..600_000 } + now
    p.edit().putString(KEY_RESTARTS, recent.joinToString(",")).apply {
      if (recent.size >= 3) {
        val prevUntil = p.getLong(KEY_SAFE_UNTIL, 0)
        val prevLevel = p.getInt(KEY_SAFE_LEVEL, 0)
        val level = when {
          prevUntil > now -> prevLevel // still in safe mode: not shortened, not doubled
          prevUntil > 0 && now - prevUntil <= 3_600_000 -> (prevLevel + 1).coerceAtMost(MAX_SAFE_LEVEL)
          else -> 0
        }
        putInt(KEY_SAFE_LEVEL, level)
        putLong(KEY_SAFE_UNTIL, maxOf(prevUntil, now + (SAFE_MS shl level)))
      }
    }.commit()
  }

  /** The intent that reopens the app, allowed to start from the background (Android 14+). */
  private fun reopenIntent(c: Context, requestCode: Int, oneShot: Boolean): PendingIntent? {
    val i = c.packageManager.getLaunchIntentForPackage(c.packageName) ?: return null
    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
    val base = if (oneShot) PendingIntent.FLAG_ONE_SHOT else PendingIntent.FLAG_UPDATE_CURRENT
    val f = if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE or base else base
    // From Android 14 whoever creates the PendingIntent must state that it may open the
    // activity from the background (it may, with the overlay permission): otherwise Android
    // blocks it. From Android 16 the name is ..._ALLOW_ALWAYS. Via reflection: the Android 5
    // APK compiles against API 33, which doesn't have these names.
    val options: android.os.Bundle? = if (Build.VERSION.SDK_INT >= 34) try {
      val o = android.app.ActivityOptions.makeBasic()
      val cls = android.app.ActivityOptions::class.java
      val mode = try { cls.getField("MODE_BACKGROUND_ACTIVITY_START_ALLOW_ALWAYS").getInt(null) }
        catch (_: Throwable) { cls.getField("MODE_BACKGROUND_ACTIVITY_START_ALLOWED").getInt(null) }
      cls.getMethod("setPendingIntentCreatorBackgroundActivityStartMode", Integer.TYPE).invoke(o, mode)
      o.toBundle()
    } catch (_: Throwable) { null } else null
    return PendingIntent.getActivity(c, requestCode, i, f, options)
  }

  private fun alarm(am: AlarmManager, at: Long, pi: PendingIntent) {
    // An exact alarm if allowed; otherwise the normal one (it still arrives, shortly after).
    try {
      if (Build.VERSION.SDK_INT >= 23) am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, pi)
      else am.setExact(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, pi)
    } catch (_: Throwable) {
      try { am.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, pi) } catch (_: Throwable) {}
    }
  }

  /** The backup alarm: set (or pushed forward) while the app lives in front, removed behind. */
  private fun backup(set: Boolean) {
    val c = context ?: return
    try {
      val am = c.getSystemService(Context.ALARM_SERVICE) as AlarmManager
      val pi = reopenIntent(c, 7272, false) ?: return
      if (set) alarm(am, SystemClock.elapsedRealtime() + BACKUP_MS, pi) else am.cancel(pi)
    } catch (_: Throwable) {}
  }

  private fun reopen() {
    val c = context
    if (c != null) try {
      count(c)
      // Already counted here: the next start doesn't count it a second time. It also
      // removes the backup alarm, which would otherwise fire while the new app loads.
      deliberateExit(c)
      val pi = reopenIntent(c, 7171, true)
      if (pi != null) alarm(c.getSystemService(Context.ALARM_SERVICE) as AlarmManager, SystemClock.elapsedRealtime() + 1500, pi)
    } catch (_: Throwable) {}
    android.os.Process.killProcess(android.os.Process.myPid())
  }

  /** Milliseconds of safe mode left (0 = normal); never more than the longest step, even if the clock changes. */
  fun safeModeMs(c: Context): Double {
    val until = prefs(c).getLong(KEY_SAFE_UNTIL, 0)
    return (until - System.currentTimeMillis()).coerceIn(0L, SAFE_MS shl MAX_SAFE_LEVEL).toDouble()
  }
}
