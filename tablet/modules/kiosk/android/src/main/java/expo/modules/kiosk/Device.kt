package expo.modules.kiosk

import android.app.Activity
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Base64
import android.view.WindowManager
import com.facebook.react.modules.network.OkHttpClientProvider
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * The generic tablet functions a mini app may want one day: audio, speech, volume,
 * display, sensors, permissions, apps and intents, files, system commands. They are the
 * "floor" of the base APK: what isn't here is done through the Bridge (reflection).
 * All of them take and return JSON, so the contract doesn't change with Expo versions.
 */
object Device {
  private val handler = Handler(Looper.getMainLooper())
  private val nextId = AtomicInteger(1)
  var emit: (JSONObject) -> Unit = {}

  /** Between one mini app and the next: sounds, speech, sensors, light and wakelocks go back to zero. */
  fun reset(c: Context, a: Activity?) {
    stop(0)
    // Only stop: shutting the engine down while it works crashes Pico TTS on Android 5 (with
    // the system error dialog on top of the kiosk). There is a single object, reused.
    stopSpeaking()
    try { stopSensor(c, 0) } catch (_: Throwable) {}
    brightness(a, -1.0)
    // Views added over the app through the bridge (addContentView): only React Native stays.
    a?.runOnUiThread {
      try {
        val root = a.findViewById<android.view.ViewGroup>(android.R.id.content)
        while (root != null && root.childCount > 1) root.removeViewAt(root.childCount - 1)
      } catch (_: Throwable) {}
    }
  }

  private fun stream(name: String?): Int = when (name) {
    "alarm" -> AudioManager.STREAM_ALARM
    "notification" -> AudioManager.STREAM_NOTIFICATION
    "ring" -> AudioManager.STREAM_RING
    "voice", "call" -> AudioManager.STREAM_VOICE_CALL
    "system" -> AudioManager.STREAM_SYSTEM
    else -> AudioManager.STREAM_MUSIC
  }

  private fun onMain(f: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) f() else handler.post(f)
  }

  // ---------------------------------------------------------------- volume

  /** The volume of a stream (0..1). With `level` >= 0 it sets it first. */
  fun volume(c: Context, name: String, level: Double): Double {
    val a = c.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    val s = stream(name)
    val max = a.getStreamMaxVolume(s)
    if (level >= 0) try { a.setStreamVolume(s, Math.round(level.coerceIn(0.0, 1.0) * max).toInt(), 0) } catch (_: Exception) {}
    return if (max > 0) a.getStreamVolume(s).toDouble() / max else 0.0
  }

  // ---------------------------------------------------------------- audio

  private val players = ConcurrentHashMap<Int, MediaPlayer>()

  /**
   * Plays a file or a URL (mp3, ogg, wav, streaming radio). options: {stream, volume
   * 0..1, loop}. Events: {type:"audio", id, state: "playing"|"ended"|"error"}.
   */
  fun play(c: Context, source: String, options: String): Int {
    val o = if (options.isBlank()) JSONObject() else JSONObject(options)
    val id = nextId.getAndIncrement()
    onMain {
      try {
        val m = MediaPlayer()
        players[id] = m
        @Suppress("DEPRECATION") m.setAudioStreamType(stream(o.optString("stream", "music")))
        if (source.startsWith("/")) m.setDataSource(source) else m.setDataSource(c.applicationContext, Uri.parse(source))
        m.isLooping = o.optBoolean("loop", false)
        val v = o.optDouble("volume", 1.0).toFloat()
        m.setVolume(v, v)
        m.setOnPreparedListener { it.start(); emit(JSONObject().put("type", "audio").put("id", id).put("state", "playing")) }
        m.setOnCompletionListener { emit(JSONObject().put("type", "audio").put("id", id).put("state", "ended")); stop(id) }
        m.setOnErrorListener { _, what, extra ->
          emit(JSONObject().put("type", "audio").put("id", id).put("state", "error").put("detail", "$what/$extra")); stop(id); true
        }
        m.prepareAsync()
      } catch (e: Exception) {
        players.remove(id)?.release()
        emit(JSONObject().put("type", "audio").put("id", id).put("state", "error").put("detail", e.message ?: ""))
      }
    }
    return id
  }

  /** Stops a sound (id), or all of them with id 0. */
  fun stop(id: Int) {
    onMain {
      val which = if (id == 0) players.keys.toList() else listOf(id)
      for (k in which) players.remove(k)?.let { try { it.stop() } catch (_: Exception) {}; it.release() }
    }
  }

  // ---------------------------------------------------------------- speech

  private var tts: TextToSpeech? = null
  private var ready = false
  private val pending = mutableListOf<Pair<String, JSONObject>>()

  /**
   * Speaks a text. options: {language, rate (1 = normal), pitch, stream, queue (appends
   * instead of interrupting), id, raiseVolume}. Event at the end of the sentence:
   * {type:"speech", id, state:"done"}.
   */
  fun speak(c: Context, text: String, options: String): Boolean {
    val o = if (options.isBlank()) JSONObject() else JSONObject(options)
    onMain {
      val v = tts
      if (v == null) {
        if (pending.size < 50) pending.add(Pair(text, o))
        tts = TextToSpeech(c.applicationContext) { status ->
          ready = status == TextToSpeech.SUCCESS
          if (!ready) {
            // Engine not ready (it happens at boot): retry at the next sentence.
            try { tts?.shutdown() } catch (_: Throwable) {}
            tts = null
            pending.clear()
            emit(JSONObject().put("type", "speech").put("id", o.optString("id", "mosaipy")).put("state", "error").put("detail", "text-to-speech not available"))
            return@TextToSpeech
          }
          tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(id: String?) { emit(JSONObject().put("type", "speech").put("id", id ?: "").put("state", "start")) }
            override fun onDone(id: String?) { emit(JSONObject().put("type", "speech").put("id", id ?: "").put("state", "done")) }
            @Deprecated("") override fun onError(id: String?) { emit(JSONObject().put("type", "speech").put("id", id ?: "").put("state", "error")) }
          })
          if (ready) pending.forEach { (t, x) -> say(c, t, x) }
          pending.clear()
        }
      } else if (ready) say(c, text, o) else if (pending.size < 50) pending.add(Pair(text, o))
    }
    return true
  }

  private fun say(c: Context, text: String, o: JSONObject) {
    val v = tts ?: return
    val s = stream(o.optString("stream", "alarm"))
    if (o.optBoolean("raiseVolume", true) && s == AudioManager.STREAM_ALARM) {
      val a = c.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      val min = (a.getStreamMaxVolume(s) * 0.8).toInt()
      if (a.getStreamVolume(s) < min) try { a.setStreamVolume(s, min, 0) } catch (_: Exception) {}
    }
    try { v.language = Locale.forLanguageTag(o.optString("language", Locale.getDefault().toLanguageTag())) } catch (_: Exception) {}
    v.setSpeechRate(o.optDouble("rate", 1.0).toFloat())
    v.setPitch(o.optDouble("pitch", 1.0).toFloat())
    val p = Bundle()
    p.putInt(TextToSpeech.Engine.KEY_PARAM_STREAM, s)
    v.speak(text, if (o.optBoolean("queue", false)) TextToSpeech.QUEUE_ADD else TextToSpeech.QUEUE_FLUSH, p, o.optString("id", "mosaipy"))
  }

  fun stopSpeaking() { onMain { try { tts?.stop() } catch (_: Exception) {} } }

  /** Shuts speech down completely (between one mini app and the next): the next sentence restarts it. */
  fun shutdownSpeech() {
    onMain {
      try { tts?.stop() } catch (_: Throwable) {}
      try { tts?.shutdown() } catch (_: Throwable) {}
      tts = null
      ready = false
      pending.clear()
    }
  }

  /** The languages the tablet's voice can speak (empty until speech has started). */
  fun voiceLanguages(): List<String> = try {
    tts?.availableLanguages?.map { it.toLanguageTag() }?.sorted() ?: emptyList()
  } catch (_: Exception) { emptyList() }

  // ---------------------------------------------------------------- microphone

  /** Listens to the microphone for `ms` and says how much noise there is (needs RECORD_AUDIO). */
  fun microphone(ms: Int): Map<String, Any> {
    val freq = 8000
    val min = AudioRecord.getMinBufferSize(freq, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
    if (min <= 0) return mapOf("error" to "microphone not available")
    val r = try { AudioRecord(MediaRecorder.AudioSource.MIC, freq, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, min * 2) }
    catch (e: Exception) { return mapOf("error" to (e.message ?: "permission?")) }
    if (r.state != AudioRecord.STATE_INITIALIZED) { r.release(); return mapOf("error" to "microphone permission missing") }
    var sum = 0.0
    var n = 0L
    var peak = 0
    val buf = ShortArray(min)
    val end = System.currentTimeMillis() + ms.coerceIn(100, 10000)
    try {
      r.startRecording()
      while (System.currentTimeMillis() < end) {
        val read = r.read(buf, 0, buf.size)
        for (i in 0 until maxOf(0, read)) { val x = buf[i].toInt(); sum += x.toDouble() * x; n++; if (Math.abs(x) > peak) peak = Math.abs(x) }
      }
    } finally { try { r.stop() } catch (_: Exception) {}; r.release() }
    val rms = if (n > 0) Math.sqrt(sum / n) / 32768.0 else 0.0
    return mapOf("rms" to rms, "peak" to peak / 32768.0, "db" to (if (rms > 0) 20 * Math.log10(rms) else -120.0))
  }

  // ---------------------------------------------------------------- display

  /** Brightness of this window, 0..1; -1 = the system's. */
  fun brightness(a: Activity?, v: Double): Boolean {
    a ?: return false
    a.runOnUiThread {
      val p = a.window.attributes
      p.screenBrightness = if (v < 0) WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE else v.toFloat().coerceIn(0.01f, 1f)
      a.window.attributes = p
    }
    return true
  }

  fun keepScreenOn(a: Activity?, on: Boolean): Boolean {
    a ?: return false
    a.runOnUiThread { if (on) a.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) else a.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
    return true
  }

  /** Turns the screen back on (even if turned off with the button or by screenOff). */
  @Suppress("DEPRECATION")
  fun screenOn(c: Context, a: Activity?): Boolean {
    val pm = c.getSystemService(Context.POWER_SERVICE) as PowerManager
    val wl = pm.newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP or PowerManager.ON_AFTER_RELEASE, "mosaipy:wake")
    wl.acquire(3000)
    a?.runOnUiThread {
      a.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED)
    }
    return true
  }

  /** Turns the screen off: only as Device Owner (lockNow). Otherwise false: dim the light instead. */
  fun screenOff(c: Context, a: Activity?, admin: ComponentName): Boolean {
    val dpm = c.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
    a?.runOnUiThread { a.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
    if (!dpm.isAdminActive(admin)) return false
    return try { dpm.lockNow(); true } catch (_: Exception) { false }
  }

  fun rebootDevice(c: Context, admin: ComponentName): Boolean {
    val dpm = c.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
    if (Build.VERSION.SDK_INT < 24 || !dpm.isDeviceOwnerApp(c.packageName)) return false
    return try { dpm.reboot(admin); true } catch (_: Exception) { false }
  }

  // ---------------------------------------------------------------- sensors

  private val listeners = ConcurrentHashMap<Int, SensorEventListener>()

  fun sensors(c: Context): List<Map<String, Any>> {
    val sm = c.getSystemService(Context.SENSOR_SERVICE) as SensorManager
    return sm.getSensorList(Sensor.TYPE_ALL).map { mapOf("type" to it.type, "name" to it.name, "vendor" to it.vendor) }
  }

  /**
   * Listens to a sensor (type from android.hardware.Sensor: 5 = light, 8 = proximity,
   * 1 = accelerometer...), at most one event every `everyMs`: {type:"sensor", id, values}.
   */
  fun listenSensor(c: Context, type: Int, everyMs: Int): Int {
    val sm = c.getSystemService(Context.SENSOR_SERVICE) as SensorManager
    val s = sm.getDefaultSensor(type) ?: return 0
    val id = nextId.getAndIncrement()
    var last = 0L
    val l = object : SensorEventListener {
      override fun onSensorChanged(e: SensorEvent) {
        val now = System.currentTimeMillis()
        if (now - last < everyMs) return
        last = now
        try {
          emit(JSONObject().put("type", "sensor").put("id", id).put("sensor", type)
            .put("values", JSONArray().also { a -> e.values.forEach { a.put(if (it.isNaN() || it.isInfinite()) JSONObject.NULL else it.toDouble()) } }).put("accuracy", e.accuracy))
        } catch (_: Throwable) {}
      }
      override fun onAccuracyChanged(s: Sensor?, p: Int) {}
    }
    if (!sm.registerListener(l, s, SensorManager.SENSOR_DELAY_NORMAL)) return 0
    listeners[id] = l
    return id
  }

  fun stopSensor(c: Context, id: Int) {
    val sm = c.getSystemService(Context.SENSOR_SERVICE) as SensorManager
    val which = if (id == 0) listeners.keys.toList() else listOf(id)
    for (k in which) listeners.remove(k)?.let { sm.unregisterListener(it) }
  }

  // ---------------------------------------------------------------- permissions

  fun permissions(c: Context, names: List<String>): Map<String, Boolean> =
    names.associateWith { n -> Build.VERSION.SDK_INT < 23 || c.checkSelfPermission(full(n)) == PackageManager.PERMISSION_GRANTED }

  /** Requests the permissions (Android dialog). Read the answer later with permissions(). */
  fun requestPermissions(a: Activity?, names: List<String>): Boolean {
    if (Build.VERSION.SDK_INT < 23) return true
    a ?: return false
    a.runOnUiThread { try { a.requestPermissions(names.map(::full).toTypedArray(), 4343) } catch (_: Exception) {} }
    return true
  }

  private fun full(n: String) = if (n.contains('.')) n else "android.permission.$n"

  // ---------------------------------------------------------------- intents and apps

  /**
   * An Intent from JSON: {action, data, type, package, class, categories[], extras{}, flags}.
   * extras: strings, numbers, booleans; {"int": n} / {"long": n} / {"float": n} to force the type.
   * Public on purpose: system.startForResult reaches it through the bridge.
   */
  fun intentFromJson(json: String): Intent {
    val o = JSONObject(json)
    val i = Intent()
    if (o.has("action")) i.action = o.getString("action")
    val data = o.optString("data", "")
    val type = o.optString("type", "")
    if (data.isNotEmpty() && type.isNotEmpty()) i.setDataAndType(Uri.parse(data), type)
    else if (data.isNotEmpty()) i.data = Uri.parse(data)
    else if (type.isNotEmpty()) i.type = type
    if (o.has("package")) i.setPackage(o.getString("package"))
    if (o.has("class")) i.component = ComponentName(o.optString("package"), o.getString("class"))
    o.optJSONArray("categories")?.let { c -> for (k in 0 until c.length()) i.addCategory(c.getString(k)) }
    o.optJSONObject("extras")?.let { e ->
      for (k in e.keys()) {
        when (val v = e.get(k)) {
          is String -> i.putExtra(k, v)
          is Boolean -> i.putExtra(k, v)
          is Int -> i.putExtra(k, v)
          is Long -> i.putExtra(k, v)
          is Double -> i.putExtra(k, v)
          is JSONObject -> when {
            v.has("int") -> i.putExtra(k, v.getInt("int"))
            v.has("long") -> i.putExtra(k, v.getLong("long"))
            v.has("float") -> i.putExtra(k, v.getDouble("float").toFloat())
          }
          is JSONArray -> i.putExtra(k, Array(v.length()) { v.getString(it) })
        }
      }
    }
    if (o.has("flags")) i.flags = o.getInt("flags")
    return i
  }

  fun open(c: Context, a: Activity?, json: String): Boolean = try {
    val i = intentFromJson(json)
    if (a != null) a.startActivity(i) else c.startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    true
  } catch (_: Exception) { false }

  fun broadcast(c: Context, json: String): Boolean = try { c.sendBroadcast(intentFromJson(json)); true } catch (_: Exception) { false }

  fun apps(c: Context): List<Map<String, Any>> {
    val pm = c.packageManager
    val i = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
    return pm.queryIntentActivities(i, 0).map {
      mapOf("package" to it.activityInfo.packageName, "name" to it.loadLabel(pm).toString(), "class" to it.activityInfo.name)
    }
  }

  // ---------------------------------------------------------------- system commands

  /** Runs a program on the tablet (no root: ping, getprop, the app's logcat, ...). */
  fun shell(command: List<String>, ms: Int): Map<String, Any> {
    return try {
      val p = ProcessBuilder(command).redirectErrorStream(false).start()
      val stdout = StringBuilder()
      val stderr = StringBuilder()
      val t1 = Thread { try { p.inputStream.bufferedReader().forEachLine { if (stdout.length < 200000) stdout.append(it).append('\n') } } catch (_: Exception) {} }
      val t2 = Thread { try { p.errorStream.bufferedReader().forEachLine { if (stderr.length < 50000) stderr.append(it).append('\n') } } catch (_: Exception) {} }
      t1.start(); t2.start()
      val finished = waitFor(p, ms.toLong())
      if (!finished) {
        p.destroy()
        // A grandchild (sh -c "logcat") keeps the pipes open: close them from here.
        try { p.inputStream.close() } catch (_: Exception) {}
        try { p.errorStream.close() } catch (_: Exception) {}
        try { p.outputStream.close() } catch (_: Exception) {}
      }
      t1.join(1000); t2.join(1000)
      mapOf("code" to (if (finished) p.exitValue() else -1), "stdout" to synchronized(stdout) { stdout.toString() }, "stderr" to synchronized(stderr) { stderr.toString() }, "timedOut" to !finished)
    } catch (e: Exception) {
      mapOf("code" to -1, "stdout" to "", "stderr" to (e.message ?: ""), "timedOut" to false)
    }
  }

  // Process.waitFor(timeout) exists only from Java 8 / Android 8.
  private fun waitFor(p: Process, ms: Long): Boolean {
    val end = System.currentTimeMillis() + ms
    while (System.currentTimeMillis() < end) {
      try { p.exitValue(); return true } catch (_: IllegalThreadStateException) {}
      Thread.sleep(50)
    }
    return false
  }

  // ---------------------------------------------------------------- files

  /**
   * The mini apps' folder, inside the app (deleted only by uninstalling). The folder name is
   * part of the stored data and of the FileProvider paths (res/xml/file_paths.xml): it
   * doesn't change.
   */
  fun filesDir(c: Context): File = File(c.filesDir, "miniapp").apply { mkdirs() }

  private fun file(c: Context, name: String): File {
    val base = filesDir(c).canonicalFile
    val f = File(base, name).canonicalFile
    if (f.path != base.path && !f.path.startsWith(base.path + File.separator)) throw SecurityException("outside the folder: $name")
    return f
  }

  fun path(c: Context, name: String): String = file(c, name).path

  /** Downloads a URL into a file (even a large one: video, audio). sha256 optional. */
  fun download(c: Context, url: String, name: String, sha256: String): Map<String, Any> {
    val f = file(c, name)
    f.parentFile?.mkdirs()
    val tmp = File(f.path + ".partial-" + nextId.getAndIncrement())
    return try {
      val client = OkHttpClientProvider.getOkHttpClient().newBuilder().readTimeout(60, TimeUnit.SECONDS).build()
      val md = MessageDigest.getInstance("SHA-256")
      var bytes = 0L
      client.newCall(Request.Builder().url(url).build()).execute().use { r ->
        if (!r.isSuccessful) return mapOf("ok" to false, "error" to "http ${r.code}")
        r.body!!.byteStream().use { input ->
          tmp.outputStream().use { output ->
            val buf = ByteArray(65536)
            while (true) { val n = input.read(buf); if (n < 0) break; output.write(buf, 0, n); md.update(buf, 0, n); bytes += n }
          }
        }
      }
      val digest = md.digest().joinToString("") { "%02x".format(it) }
      if (sha256.isNotEmpty() && !sha256.equals(digest, true)) { tmp.delete(); return mapOf("ok" to false, "error" to "checksum mismatch") }
      f.delete()
      if (!tmp.renameTo(f)) { tmp.delete(); return mapOf("ok" to false, "error" to "file not saved") }
      mapOf("ok" to true, "bytes" to bytes.toDouble(), "path" to f.path, "sha256" to digest)
    } catch (e: Exception) {
      tmp.delete()
      mapOf("ok" to false, "error" to (e.message ?: e.javaClass.simpleName))
    }
  }

  fun read(c: Context, name: String, base64: Boolean): String? {
    val f = file(c, name)
    if (!f.exists()) return null
    return if (base64) Base64.encodeToString(f.readBytes(), Base64.NO_WRAP) else f.readText()
  }

  fun write(c: Context, name: String, data: String, base64: Boolean, append: Boolean): Boolean {
    val f = file(c, name)
    f.parentFile?.mkdirs()
    val b = if (base64) Base64.decode(data, Base64.DEFAULT) else data.toByteArray(Charsets.UTF_8)
    // A library loaded through the bridge becomes read-only: rewriting it means replacing it.
    if (f.exists() && !f.canWrite()) { if (append) f.setWritable(true, true) else f.delete() }
    if (append) f.appendBytes(b) else f.writeBytes(b)
    return true
  }

  fun list(c: Context, sub: String): List<Map<String, Any>> {
    val d = file(c, sub)
    val base = filesDir(c).canonicalPath
    return (d.listFiles() ?: emptyArray()).map {
      mapOf("name" to it.canonicalPath.removePrefix(base).trimStart('/'), "bytes" to it.length().toDouble(),
        "directory" to it.isDirectory, "modified" to it.lastModified().toDouble())
    }
  }

  fun remove(c: Context, name: String): Boolean = file(c, name).let { if (it.isDirectory) it.deleteRecursively() else it.delete() }

  fun space(c: Context): Map<String, Any> {
    val d = c.filesDir
    return mapOf("free" to d.freeSpace.toDouble(), "total" to d.totalSpace.toDouble())
  }
}
