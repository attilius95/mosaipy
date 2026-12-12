package expo.modules.kiosk

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.lang.reflect.Constructor
import java.lang.reflect.InvocationHandler
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Method
import java.lang.reflect.Modifier
import java.lang.reflect.Proxy
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.io.Closeable
import java.io.File
import java.io.InputStream

/**
 * The BRIDGE: a mini app reaches all of Android, without a new APK.
 *
 * The base APK can't know what will be needed tomorrow (a sensor, Bluetooth, a USB
 * printer, a system setting). Instead of adding a Kotlin function for every need (that is,
 * a new APK every time) here the mini app calls by name any Java class and method on the
 * tablet (reflection), with the permissions the APK already declares. Objects stay here and
 * the mini app holds them by "handle" ({"h": 12}); Java listeners (interfaces) and
 * broadcasts become JS events.
 *
 * Mini apps are trusted code (uploaded by the account owner, see miniapp.tsx): the bridge
 * opens nothing to anyone outside the tablet.
 *
 * Request (JSON): {op, class?, object?, name?, args?, types?, interfaces?, actions?, steps?}
 *   op: static | new | method | get | set | class | implement | receiver | values |
 *       release | releaseAll | sequence | loadDex | thread | stream | reply | count | reset
 *
 * Also:
 *  - implement also accepts an abstract or concrete CLASS (BluetoothGattCallback,
 *    ScanCallback, CameraDevice.StateCallback, NetworkCallback...): the subclass is
 *    generated on the fly (dexmaker). constructorArgs/constructorTypes for the constructor.
 *  - waitMs: the Java call waits (at most waitMs) for JS to answer with
 *    {op:"reply", call, value}: callbacks that must return a value decided by JS.
 *  - loadDex: an external Java library (.dex/.jar/.apk downloaded): its classes can then
 *    be found by name like Android's.
 *  - thread: any request on its own thread (result as a "thread" event).
 *  - stream: reads an InputStream on its own thread, in chunks, as "stream" events.
 *  - reset: releases everything (the app does it when the mini app changes).
 * Response (JSON): {"v": value} or {"error": "..."}.
 */
object Bridge {
  private val objects = ConcurrentHashMap<Int, Any>()
  private val nextId = AtomicInteger(1)
  private val receivers = ConcurrentHashMap<Int, BroadcastReceiver>()
  private val handler = Handler(Looper.getMainLooper())
  private val loaders = CopyOnWriteArrayList<ClassLoader>()
  private val closeables = ConcurrentHashMap<Int, Closeable>()
  private val waits = ConcurrentHashMap<Int, Wait>()
  private class Wait { val done = CountDownLatch(1); @Volatile var value: Any? = null; @Volatile var replied = false; @Volatile var original = false }

  /** Changes at every reset: the listeners of an old mini app go quiet. */
  @Volatile var generation = 0
    private set

  /** Threads for slow work (network, files, async bridge): never Expo's single queue. */
  val worker: ExecutorService = Executors.newCachedThreadPool { r -> Thread(r, "mosaipy-worker").apply { isDaemon = true } }

  // The JS thread while it runs a synchronous call: there a callback can't wait for JS.
  private val onJsThread = ThreadLocal<Boolean>()

  var context: () -> Context? = { null }
  var activity: () -> Activity? = { null }
  var react: () -> Any? = { null }
  var emit: (JSONObject) -> Unit = {}

  /** Removes everything the mini app left behind: handles, receivers, streams, waits. */
  fun reset() {
    generation++
    for ((_, rv) in receivers) try { context()?.applicationContext?.unregisterReceiver(rv) } catch (_: Throwable) {}
    receivers.clear()
    for ((_, c) in closeables) try { c.close() } catch (_: Throwable) {}
    closeables.clear()
    for ((_, w) in waits) w.done.countDown()
    waits.clear()
    loaders.clear()
    // Forgetting the objects isn't enough: sockets, cameras, players, wakelocks and
    // listeners registered with the system would stay open until the app restarts.
    val old = synchronized(reverse) { val v = objects.values.toList(); objects.clear(); reverse.clear(); v }
    val proxies = old.filter { Proxy.isProxyClass(it.javaClass) || it.javaClass.name.endsWith("_Proxy") }
    for (o in proxies) detachFromSystem(o)
    for (o in old) if (o !in proxies) release(o)
    // A mini app that wrapped the activity's Window.Callback (keys): the original is put back.
    handler.post {
      try {
        val w = activity()?.window ?: return@post
        val cb = w.callback ?: return@post
        if (cb.javaClass.name.endsWith("_Proxy") || Proxy.isProxyClass(cb.javaClass)) {
          val inner = try { cb.javaClass.getMethod("getWrapped").invoke(cb) as? android.view.Window.Callback } catch (_: Throwable) { null }
          w.callback = inner ?: activity()
        }
      } catch (_: Throwable) {}
    }
  }

  /** Removes a mini app listener from the system services where it may be registered. */
  private fun detachFromSystem(l: Any) {
    val c = context()?.applicationContext ?: return
    fun attempt(f: () -> Unit) { try { f() } catch (_: Throwable) {} }
    if (l is android.hardware.SensorEventListener) attempt { (c.getSystemService(Context.SENSOR_SERVICE) as android.hardware.SensorManager).unregisterListener(l) }
    if (l is android.location.LocationListener) attempt { (c.getSystemService(Context.LOCATION_SERVICE) as android.location.LocationManager).removeUpdates(l) }
    if (l is android.net.ConnectivityManager.NetworkCallback) attempt { (c.getSystemService(Context.CONNECTIVITY_SERVICE) as android.net.ConnectivityManager).unregisterNetworkCallback(l) }
    @Suppress("DEPRECATION")
    if (l is android.bluetooth.BluetoothAdapter.LeScanCallback) attempt { android.bluetooth.BluetoothAdapter.getDefaultAdapter()?.stopLeScan(l) }
    if (l is android.bluetooth.le.ScanCallback) attempt { android.bluetooth.BluetoothAdapter.getDefaultAdapter()?.bluetoothLeScanner?.stopScan(l) }
    if (l is android.media.AudioManager.OnAudioFocusChangeListener) attempt { @Suppress("DEPRECATION") (c.getSystemService(Context.AUDIO_SERVICE) as android.media.AudioManager).abandonAudioFocus(l) }
  }

  /** Closes or releases an object that holds a resource (file, socket, hardware, view). */
  @Suppress("DEPRECATION")
  private fun release(o: Any) {
    fun attempt(f: () -> Unit) { try { f() } catch (_: Throwable) {} }
    // Things owned by the app or the system, shared: never closed.
    val n = o.javaClass.name
    if (o === System.out || o === System.err || o === System.`in` || o is android.content.res.AssetManager ||
      o is java.util.concurrent.ExecutorService || o is Context || o is ClassLoader ||
      n.startsWith("expo.") || n.startsWith("com.facebook.") || n.startsWith("okhttp3.") || n.startsWith("okio.") ||
      n.startsWith(context()?.packageName ?: "-")) return
    when (o) {
      is android.os.PowerManager.WakeLock -> attempt { if (o.isHeld) o.release() }
      is android.net.wifi.WifiManager.WifiLock -> attempt { if (o.isHeld) o.release() }
      is android.net.wifi.WifiManager.MulticastLock -> attempt { if (o.isHeld) o.release() }
      is android.media.MediaPlayer -> attempt { o.release() }
      is android.media.MediaRecorder -> attempt { o.release() }
      is android.media.AudioRecord -> attempt { o.release() }
      is android.media.AudioTrack -> attempt { o.release() }
      is android.media.SoundPool -> attempt { o.release() }
      is android.hardware.Camera -> attempt { o.release() }
      is android.speech.SpeechRecognizer -> handler.post { attempt { o.destroy() } }
      is android.speech.tts.TextToSpeech -> attempt { o.shutdown() }
      // Dialogs and Presentations (second screen) opened by the mini app.
      is android.app.Dialog -> handler.post { attempt { if (o.isShowing) o.dismiss() } }
      is android.view.View -> handler.post {
        // A view placed in a window of its own (WindowManager.addView, overlays).
        attempt {
          val root = o.rootView
          val decor = activity()?.window?.decorView
          if (root != null && root !== decor && root.isAttachedToWindow && root.parent?.javaClass?.name == "android.view.ViewRootImpl") {
            (context()?.applicationContext?.getSystemService(Context.WINDOW_SERVICE) as? android.view.WindowManager)?.removeViewImmediate(root)
          }
        }
      }
      is Closeable -> attempt { o.close() }
      else -> {
        // Closeable without the interface (BluetoothGatt, UsbDeviceConnection, CameraDevice...).
        val name = o.javaClass.name
        if (name.startsWith("android.bluetooth.BluetoothGatt") || name.startsWith("android.hardware.usb.") ||
          name.startsWith("android.hardware.camera2.") || o is AutoCloseable) {
          attempt { o.javaClass.getMethod("close").invoke(o) }
        }
      }
    }
  }

  fun run(request: String, ui: Boolean, fromJs: Boolean = false): String {
    if (fromJs) onJsThread.set(true)
    return try { runInner(request, ui) } finally { if (fromJs) onJsThread.remove() }
  }

  private fun runInner(request: String, ui: Boolean): String {
    val fromJs = onJsThread.get() == true
    return try {
      val r = JSONObject(request)
      val onMain = ui || r.optBoolean("ui", false)
      val v = if (onMain && Looper.myLooper() != Looper.getMainLooper()) {
        var out: Any? = null
        var error: Throwable? = null
        val done = CountDownLatch(1)
        val cancelled = AtomicBoolean(false)
        val task = Runnable {
          if (!cancelled.get()) {
            // The JS thread is waiting here: a listener called now can't wait for JS.
            if (fromJs) onJsThread.set(true)
            try { out = step(r, mutableListOf()) } catch (e: Throwable) { error = e } finally { if (fromJs) onJsThread.remove() }
          }
          done.countDown()
        }
        handler.post(task)
        val ms = r.optLong("timeoutMs", 15000)
        if (!done.await(ms, TimeUnit.MILLISECONDS)) {
          // If it hasn't started it never will; if it is already running, it finishes anyway.
          cancelled.set(true)
          handler.removeCallbacks(task)
          throw IllegalStateException("main thread busy ($ms ms)")
        }
        error?.let { throw it }
        out
      } else step(r, mutableListOf())
      JSONObject().put("v", encode(v)).toString()
    } catch (e: Throwable) {
      var c: Throwable = e
      while ((c is InvocationTargetException || c.cause != null) && c.cause != null && c.cause !== c) c = c.cause!!
      JSONObject().put("error", "${c.javaClass.name}: ${c.message ?: ""}".take(500)).toString()
    }
  }

  private fun step(r: JSONObject, results: MutableList<Any?>): Any? {
    val op = r.optString("op")
    val args = decodeList(r.optJSONArray("args"), results)
    val types = r.optJSONArray("types")?.let { a -> List(a.length()) { classFor(a.getString(it)) } }
    return when (op) {
      "static" -> call(classFor(r.getString("class")), null, r.getString("name"), args, types)
      "method" -> {
        val o = target(r.opt("object"), results) ?: throw NullPointerException("null object")
        call(o.javaClass, o, r.getString("name"), args, types)
      }
      "new" -> construct(classFor(r.getString("class")), args, types)
      "get" -> {
        val o = if (r.has("object")) target(r.opt("object"), results) else null
        val k = o?.javaClass ?: classFor(r.getString("class"))
        field(k, r.getString("name")).get(o)
      }
      "set" -> {
        val o = if (r.has("object")) target(r.opt("object"), results) else null
        val k = o?.javaClass ?: classFor(r.getString("class"))
        val f = field(k, r.getString("name"))
        f.set(o, convert(args.getOrNull(0), f.type)); null
      }
      "class" -> classFor(r.getString("class"))
      "implement" -> implement(r)
      "receiver" -> receiver(r)
      "values" -> values(target(r.opt("object"), results))
      "release" -> {
        val x = r.opt("object")
        val ids = if (x is JSONArray) List(x.length()) { x.getInt(it) } else listOf((x as Number).toInt())
        for (id in ids) {
          forget(id)
          closeables.remove(id)?.let { try { it.close() } catch (_: Throwable) {} }
          receivers.remove(id)?.let { try { context()?.applicationContext?.unregisterReceiver(it) } catch (_: Exception) {} }
        }
        null
      }
      "releaseAll" -> { reset(); null }
      "reset" -> { reset(); null }
      "count" -> objects.size
      "loadDex" -> loadDex(r)
      "thread" -> thread(r)
      "stream" -> stream(r, results)
      "reply" -> {
        val w = waits[r.getInt("call")]
        if (w != null) {
          val v = r.opt("value")
          // {"original": true}: for a class, runs the original method (super).
          if (v is JSONObject && v.optBoolean("original", false) && v.length() == 1) w.original = true
          else { w.value = decode(v, results); w.replied = true }
          w.done.countDown()
        }
        w != null
      }
      // Several steps in one go: {"$": i} in the arguments is the result of step i.
      "sequence" -> {
        val steps = r.getJSONArray("steps")
        for (i in 0 until steps.length()) results.add(step(steps.getJSONObject(i), results))
        Raw(JSONArray().also { a -> results.forEach { a.put(encode(it)) } })
      }
      else -> throw IllegalArgumentException("unknown op: $op")
    }
  }

  // ------------------------------------------------------------------ objects

  private fun target(x: Any?, results: List<Any?>): Any? = when (x) {
    null, JSONObject.NULL -> null
    is Number -> objects[x.toInt()] ?: throw IllegalArgumentException("unknown handle ${x.toInt()}")
    is String -> special(x)
    is JSONObject -> decode(x, results)
    else -> x
  }

  private fun special(name: String): Any? = when (name) {
    "context", "application" -> context()?.applicationContext
    "activity" -> activity() ?: throw IllegalStateException("no activity")
    // The ReactContext: addActivityEventListener, getCurrentActivity, the JS context...
    "react" -> react() ?: throw IllegalStateException("no React context")
    "thread" -> Thread.currentThread()
    "mainLooper" -> Looper.getMainLooper()
    // The generic services, if enabled from Android settings (Forwarding.kt).
    "accessibility" -> MosaipyAccessibilityService.instance ?: throw IllegalStateException("accessibility service not enabled")
    "notifications" -> MosaipyNotificationListener.instance ?: throw IllegalStateException("notification access not enabled")
    else -> throw IllegalArgumentException("unknown special object: $name")
  }

  // The same object always has the same handle (a listener and its events match).
  private val reverse = java.util.IdentityHashMap<Any, Int>()

  private fun handle(o: Any): Int = synchronized(reverse) {
    reverse[o]?.let { if (objects.containsKey(it)) return it }
    val id = nextId.getAndIncrement()
    objects[id] = o
    reverse[o] = id
    id
  }

  /** The object of a handle (for NativeView). */
  fun objectFor(h: Int): Any? = objects[h]

  private fun forget(id: Int) = synchronized(reverse) { objects.remove(id)?.let { reverse.remove(it) } }

  private val PRIMITIVES = mapOf(
    "int" to Integer.TYPE, "long" to java.lang.Long.TYPE, "float" to java.lang.Float.TYPE,
    "double" to java.lang.Double.TYPE, "boolean" to java.lang.Boolean.TYPE, "byte" to java.lang.Byte.TYPE,
    "short" to java.lang.Short.TYPE, "char" to Character.TYPE, "void" to Void.TYPE,
  )

  fun classFor(name: String): Class<*> {
    PRIMITIVES[name]?.let { return it }
    if (name.endsWith("[]")) return java.lang.reflect.Array.newInstance(classFor(name.dropLast(2)), 0).javaClass
    val n = if (name == "String") "java.lang.String" else name
    try { return Class.forName(n) } catch (_: ClassNotFoundException) {}
    try { return Class.forName(n, true, Bridge::class.java.classLoader) } catch (e: ClassNotFoundException) {
      // Libraries loaded by the mini app (loadDex), the latest first.
      for (l in loaders.reversed()) try { return Class.forName(n, true, l) } catch (_: ClassNotFoundException) {}
      throw e
    }
  }

  private fun field(k: Class<*>, name: String): java.lang.reflect.Field {
    var c: Class<*>? = k
    while (c != null) {
      try { return c.getField(name) } catch (_: NoSuchFieldException) {}
      try { return c.getDeclaredField(name).apply { isAccessible = true } } catch (_: NoSuchFieldException) {}
      c = c.superclass
    }
    throw NoSuchFieldException(name)
  }

  // ------------------------------------------------------------------ calls

  private fun call(k: Class<*>, o: Any?, name: String, args: List<Any?>, types: List<Class<*>>?): Any? {
    val m: Method = if (types != null) findExact(k, name, types.toTypedArray())
    else pick(methods(k, name, o == null), args) ?: throw NoSuchMethodException("${k.name}.$name with ${args.size} arguments")
    try { m.isAccessible = true } catch (_: Exception) {}
    return m.invoke(o, *adapt(m.parameterTypes, args, m.isVarArgs))
  }

  private fun findExact(k: Class<*>, name: String, types: Array<Class<*>>): Method {
    var c: Class<*>? = k
    while (c != null) {
      try { return c.getMethod(name, *types) } catch (_: NoSuchMethodException) {}
      try { return c.getDeclaredMethod(name, *types) } catch (_: NoSuchMethodException) {}
      c = c.superclass
    }
    throw NoSuchMethodException("${k.name}.$name(${types.joinToString { it.name }})")
  }

  /** The public methods with that name; those declared by public classes first. */
  private fun methods(k: Class<*>, name: String, statics: Boolean): List<Method> {
    val all = LinkedHashMap<String, Method>()
    fun add(m: Method) {
      if (m.name != name || Modifier.isStatic(m.modifiers) != statics) return
      val signature = m.parameterTypes.joinToString(",") { it.name }
      val before = all[signature]
      if (before == null || (!Modifier.isPublic(before.declaringClass.modifiers) && Modifier.isPublic(m.declaringClass.modifiers))) all[signature] = m
    }
    k.methods.forEach(::add)
    // Public interfaces implemented by non-public classes (many system objects).
    var c: Class<*>? = k
    while (c != null) { c.interfaces.forEach { i -> i.methods.forEach(::add) }; c = c.superclass }
    if (all.isEmpty()) {
      c = k
      while (c != null) { c.declaredMethods.forEach(::add); c = c.superclass }
    }
    return all.values.toList()
  }

  private fun construct(k: Class<*>, args: List<Any?>, types: List<Class<*>>?): Any {
    val c: Constructor<*> = if (types != null) k.getDeclaredConstructor(*types.toTypedArray())
    else {
      val all = (k.constructors.toList() + k.declaredConstructors.toList()).distinct()
      var best: Constructor<*>? = null
      var points = -1
      for (x in all) {
        val p = score(x.parameterTypes, args, x.isVarArgs)
        if (p > points) { points = p; best = x }
      }
      best ?: throw NoSuchMethodException("new ${k.name} with ${args.size} arguments")
    }
    try { c.isAccessible = true } catch (_: Exception) {}
    return c.newInstance(*adapt(c.parameterTypes, args, c.isVarArgs))
  }

  private fun pick(candidates: List<Method>, args: List<Any?>): Method? {
    var best: Method? = null
    var points = -1
    for (m in candidates) {
      val p = score(m.parameterTypes, args, m.isVarArgs)
      if (p > points) { points = p; best = m }
    }
    return best
  }

  /** -1 = doesn't fit; higher = better match. */
  private fun score(types: Array<Class<*>>, args: List<Any?>, varargs: Boolean): Int {
    var exact = -1
    if (types.size == args.size) {
      var total = 2
      for (i in types.indices) { val p = fit(types[i], args[i]); if (p < 0) { total = -1; break }; total += p }
      exact = total
    }
    if (exact >= 0 || !varargs || args.size < types.size - 1) return exact
    // Varargs: also with a single variable argument (String.format("%d", 5)).
    var total = 1
    for (i in 0 until types.size - 1) { val p = fit(types[i], args[i]); if (p < 0) return -1; total += p }
    val el = types.last().componentType!!
    for (i in types.size - 1 until args.size) { val p = fit(el, args[i]); if (p < 0) return -1; total += p }
    return total
  }

  private fun boxed(t: Class<*>): Class<*> = when (t) {
    Integer.TYPE -> Integer::class.java; java.lang.Long.TYPE -> java.lang.Long::class.java
    java.lang.Float.TYPE -> java.lang.Float::class.java; java.lang.Double.TYPE -> java.lang.Double::class.java
    java.lang.Boolean.TYPE -> java.lang.Boolean::class.java; java.lang.Byte.TYPE -> java.lang.Byte::class.java
    java.lang.Short.TYPE -> java.lang.Short::class.java; Character.TYPE -> Character::class.java
    else -> t
  }

  private fun fit(t: Class<*>, a: Any?): Int {
    if (a == null) return if (t.isPrimitive) -1 else 1
    if (a is Typed) return if (a.type == t || boxed(a.type) == boxed(t)) 10 else if (t.isInstance(a.value)) 3 else -1
    val b = boxed(t)
    if (a is Number) {
      val integer = a is Int || a is Long || (a is Double && a == Math.floor(a) && !a.isInfinite())
      return when (b) {
        Integer::class.java -> if (integer && a.toDouble() in Int.MIN_VALUE.toDouble()..Int.MAX_VALUE.toDouble()) 6 else -1
        java.lang.Long::class.java -> if (integer) 5 else -1
        java.lang.Double::class.java -> if (integer) 4 else 6
        java.lang.Float::class.java -> if (integer) 3 else 5
        java.lang.Short::class.java, java.lang.Byte::class.java -> if (integer) 2 else -1
        Number::class.java, Any::class.java -> 1
        else -> -1
      }
    }
    if (a is Boolean) return if (b == java.lang.Boolean::class.java) 6 else if (b == Any::class.java) 1 else -1
    if (a is String) return when {
      b == String::class.java -> 6
      (b == java.lang.Long::class.java) && a.toLongOrNull() != null -> 2
      b == CharSequence::class.java -> 5
      b == Character::class.java && a.length == 1 -> 3
      b == android.net.Uri::class.java -> 2
      b == Any::class.java -> 1
      else -> -1
    }
    if (a is List<*> && t.isArray) return 3
    if (t.isInstance(a)) return if (t == a.javaClass) 8 else if (t == Any::class.java) 1 else 4
    return -1
  }

  private fun adapt(types: Array<Class<*>>, args: List<Any?>, varargs: Boolean): Array<Any?> {
    if (varargs && (args.size != types.size || (args.isNotEmpty() && fit(types.last(), args.last()) < 0))) {
      val fixed = types.size - 1
      val out = arrayOfNulls<Any?>(types.size)
      for (i in 0 until fixed) out[i] = convert(args[i], types[i])
      val el = types.last().componentType!!
      val rest = java.lang.reflect.Array.newInstance(el, args.size - fixed)
      for (i in fixed until args.size) java.lang.reflect.Array.set(rest, i - fixed, convert(args[i], el))
      out[fixed] = rest
      return out
    }
    return Array(types.size) { convert(args[it], types[it]) }
  }

  fun convert(a: Any?, t: Class<*>): Any? {
    if (a == null) return null
    if (a is Typed) return convert(a.value, t)
    val b = boxed(t)
    if (a is Number) return when (b) {
      Integer::class.java -> a.toInt(); java.lang.Long::class.java -> a.toLong()
      java.lang.Float::class.java -> a.toFloat(); java.lang.Double::class.java -> a.toDouble()
      java.lang.Short::class.java -> a.toShort(); java.lang.Byte::class.java -> a.toByte()
      else -> a
    }
    if (a is String && b == java.lang.Long::class.java) a.toLongOrNull()?.let { return it }
    if (a is String && b == Character::class.java) return a[0]
    if (a is String && b == android.net.Uri::class.java) return android.net.Uri.parse(a)
    if (a is List<*> && t.isArray) {
      val el = t.componentType!!
      val arr = java.lang.reflect.Array.newInstance(el, a.size)
      a.forEachIndexed { i, x -> java.lang.reflect.Array.set(arr, i, convert(x, el)) }
      return arr
    }
    return a
  }

  /** A value with the Java type chosen by the mini app: {"type": "long", "value": 5}. */
  private class Typed(val type: Class<*>, val value: Any?)

  // ------------------------------------------------------------------ JSON <-> Java

  private fun decodeList(a: JSONArray?, results: List<Any?>): List<Any?> =
    if (a == null) emptyList() else List(a.length()) { decode(a.opt(it), results) }

  private fun decode(x: Any?, results: List<Any?>): Any? = when (x) {
    null, JSONObject.NULL -> null
    is JSONArray -> decodeList(x, results)
    is JSONObject -> when {
      x.has("h") -> objects[x.getInt("h")] ?: throw IllegalArgumentException("unknown handle ${x.getInt("h")}")
      x.has("$") -> results[x.getInt("$")]
      x.has("special") -> special(x.getString("special"))
      x.has("base64") -> Base64.decode(x.getString("base64"), Base64.DEFAULT)
      x.has("classOf") -> classFor(x.getString("classOf"))
      x.has("array") -> {
        val el = classFor(x.getString("array"))
        val v = decodeList(x.optJSONArray("values"), results)
        val arr = java.lang.reflect.Array.newInstance(el, v.size)
        v.forEachIndexed { i, e -> java.lang.reflect.Array.set(arr, i, convert(e, el)) }
        arr
      }
      x.has("type") -> { val k = classFor(x.getString("type")); Typed(k, convert(decode(x.opt("value"), results), k)) }
      x.has("map") -> {
        val m = x.getJSONObject("map")
        val out = HashMap<String, Any?>()
        for (k in m.keys()) out[k] = decode(m.opt(k), results)
        out
      }
      else -> throw IllegalArgumentException("value not understood: $x")
    }
    else -> x
  }

  /** Java -> JSON: simple values pass through, objects become handles. */
  fun encode(v: Any?, handles: Boolean = true): Any? = when (v) {
    null, Unit -> JSONObject.NULL
    is Raw -> v.json
    is Boolean, is String -> v
    is Int, is Short, is Byte -> (v as Number).toLong()
    // Beyond 2^53 a JS number loses digits: then it arrives as text (convert takes it back).
    is Long -> if (Math.abs(v) > 9007199254740991L) v.toString() else v
    is Float -> if (v.isNaN() || v.isInfinite()) JSONObject.NULL else v.toDouble()
    is Double -> if (v.isNaN() || v.isInfinite()) JSONObject.NULL else v
    is Char -> v.toString()
    // An enum stays an object (it can be passed back to Java), with its name in "enum".
    is Enum<*> -> jsObject(v, handles).put("enum", v.name)
    is ByteArray -> JSONObject().put("base64", Base64.encodeToString(v, Base64.NO_WRAP))
    is IntArray -> JSONArray().also { a -> v.forEach { a.put(it) } }
    is LongArray -> JSONArray().also { a -> v.forEach { a.put(it) } }
    is FloatArray -> JSONArray().also { a -> v.forEach { a.put(if (it.isNaN() || it.isInfinite()) JSONObject.NULL else it.toDouble()) } }
    is DoubleArray -> JSONArray().also { a -> v.forEach { a.put(if (it.isNaN() || it.isInfinite()) JSONObject.NULL else it) } }
    is BooleanArray -> JSONArray().also { a -> v.forEach { a.put(it) } }
    is ShortArray -> JSONArray().also { a -> v.forEach { a.put(it.toInt()) } }
    is Array<*> -> if (v.isArrayOf<String>()) JSONArray().also { a -> v.forEach { a.put(it) } } else jsObject(v, handles)
    is List<*> -> if (v.all { it == null || it is String || it is Number || it is Boolean }) JSONArray().also { a -> v.forEach { a.put(encode(it, handles)) } } else jsObject(v, handles)
    is Class<*> -> JSONObject().put("classOf", v.name).also { if (handles) it.put("h", handle(v)) }
    else -> jsObject(v, handles)
  }

  private fun jsObject(v: Any, handles: Boolean): JSONObject {
    val o = JSONObject().put("class", v.javaClass.name).put("text", try { v.toString().take(300) } catch (_: Exception) { "" })
    if (handles) o.put("h", handle(v))
    return o
  }

  /** The content of an array, a Collection, a Map or a Bundle. */
  private fun values(o: Any?): Any? = when (o) {
    null -> null
    is Bundle -> HashMap<String, Any?>().also { m -> for (k in o.keySet()) m[k] = @Suppress("DEPRECATION") o.get(k) }.let { encodeMap(it) }
    is Map<*, *> -> encodeMap(o)
    is Collection<*> -> JSONArray().also { a -> o.forEach { a.put(encode(it)) } }
    is Iterable<*> -> JSONArray().also { a -> o.forEach { a.put(encode(it)) } }
    is Iterator<*> -> JSONArray().also { a -> o.forEach { a.put(encode(it)) } }
    is java.util.Enumeration<*> -> JSONArray().also { a -> while (o.hasMoreElements()) a.put(encode(o.nextElement())) }
    is android.util.SparseArray<*> -> JSONObject().also { j -> for (i in 0 until o.size()) j.put(o.keyAt(i).toString(), encode(o.valueAt(i))) }
    // A Cursor (contacts, calendar, media, SQLite): all rows in one go.
    is android.database.Cursor -> JSONArray().also { a ->
      val columns = o.columnNames
      if (o.moveToFirst()) do {
        val row = JSONObject()
        for (i in columns.indices) row.put(columns[i], when (o.getType(i)) {
          android.database.Cursor.FIELD_TYPE_NULL -> JSONObject.NULL
          android.database.Cursor.FIELD_TYPE_INTEGER -> o.getLong(i)
          android.database.Cursor.FIELD_TYPE_FLOAT -> o.getDouble(i)
          android.database.Cursor.FIELD_TYPE_BLOB -> JSONObject().put("base64", Base64.encodeToString(o.getBlob(i), Base64.NO_WRAP))
          else -> o.getString(i)
        })
        a.put(row)
      } while (a.length() < 20000 && o.moveToNext())
    }
    else -> if (o.javaClass.isArray) JSONArray().also { a -> for (i in 0 until java.lang.reflect.Array.getLength(o)) a.put(encode(java.lang.reflect.Array.get(o, i))) }
    else throw IllegalArgumentException("${o.javaClass.name} is not a list")
  }.let { if (it is JSONObject || it is JSONArray) Raw(it) else it }

  private fun encodeMap(m: Map<*, *>): JSONObject {
    val j = JSONObject()
    for ((k, x) in m) j.put(k.toString(), encode(x))
    return j
  }

  /** Ready-made JSON: encode() leaves it as is. */
  private class Raw(val json: Any) { override fun toString() = json.toString() }

  // ------------------------------------------------------------------ events

  private fun defaultFor(t: Class<*>): Any? = when (t) {
    java.lang.Boolean.TYPE -> false
    Integer.TYPE -> 0; java.lang.Long.TYPE -> 0L; java.lang.Short.TYPE -> 0.toShort(); java.lang.Byte.TYPE -> 0.toByte()
    java.lang.Float.TYPE -> 0f; java.lang.Double.TYPE -> 0.0
    Character.TYPE -> ' '
    else -> null
  }

  /** A value fit for the return type, or the type's "empty" value: never an exception towards Android. */
  private fun returnValue(x: Any?, t: Class<*>): Any? {
    if (t == Void.TYPE) return null
    val v = try { convert(x, t) } catch (_: Throwable) { null }
    if (v == null) return defaultFor(t)
    return if (boxed(t).isInstance(v)) v else defaultFor(t)
  }

  /**
   * A Java object that implements interfaces or extends a class (even abstract): every call
   * becomes an event {type:"java", proxy, method, args[, call]}.
   * Options: returns {method: fixed value}, waitMs (wait for JS's answer), waitFor [methods
   * to wait for], methods [only these become events], everyMs (at most one event every so
   * many ms per method), handles (arguments as objects; default yes), super (for a class:
   * after the event also runs the original method; default yes), constructorArgs /
   * constructorTypes.
   */
  private fun implement(r: JSONObject): Any {
    val names = r.getJSONArray("interfaces")
    val classes = List(names.length()) { classFor(names.getString(it)) }
    val base = classes.firstOrNull { !it.isInterface }
    val interfaces = classes.filter { it.isInterface }
    val returns = r.optJSONObject("returns") ?: JSONObject()
    val handles = r.optBoolean("handles", true)
    val waitMs = r.optLong("waitMs", 0)
    val waitFor = r.optJSONArray("waitFor")?.let { a -> List(a.length()) { a.getString(it) }.toSet() }
    val onlyMethods = r.optJSONArray("methods")?.let { a -> List(a.length()) { a.getString(it) }.toSet() }
    val everyMs = r.optLong("everyMs", 0)
    val callSuper = r.optBoolean("super", true)
    val lastEmitted = ConcurrentHashMap<String, Long>()
    val gen = generation
    var mine = 0

    fun handleCall(proxy: Any, m: Method, a: Array<out Any?>?, superCall: (() -> Any?)?): Any? {
      val t = m.returnType
      if (m.declaringClass == Any::class.java || (m.name in setOf("hashCode", "equals", "toString", "finalize") && m.parameterTypes.size <= 1)) {
        return when (m.name) {
          "hashCode" -> System.identityHashCode(proxy)
          "equals" -> proxy === a?.getOrNull(0)
          "toString" -> "mosaipy.proxy#$mine"
          else -> null
        }
      }
      try {
        // A mini app that is gone: the listener goes quiet and does the most neutral thing.
        if (gen != generation) return if (superCall != null && !Modifier.isAbstract(m.modifiers)) superCall() else defaultFor(t)
        var answer: Any? = null
        var replied = false
        var original = false
        val shouldEmit = (onlyMethods == null || m.name in onlyMethods) && (everyMs <= 0 || run {
          val now = System.currentTimeMillis()
          val before = lastEmitted[m.name] ?: 0L
          if (now - before >= everyMs) { lastEmitted[m.name] = now; true } else false
        })
        if (shouldEmit) {
          val args = JSONArray()
          a?.forEach { args.put(encode(it, handles)) }
          val ev = JSONObject().put("type", "java").put("proxy", mine).put("method", m.name).put("args", args)
          val wait = waitMs > 0 && t != Void.TYPE && (waitFor == null || m.name in waitFor) && onJsThread.get() != true
          if (wait) {
            val id = nextId.getAndIncrement()
            val x = Wait()
            waits[id] = x
            emit(ev.put("call", id))
            // On the main thread at most 2 s: beyond that, Android shows "app not responding".
            val max = if (Looper.myLooper() == Looper.getMainLooper()) minOf(waitMs, 2000L) else waitMs
            x.done.await(max, TimeUnit.MILLISECONDS)
            waits.remove(id)
            if (x.replied) { answer = x.value; replied = true }
            if (x.original) original = true
          } else emit(ev)
        }
        if (original && superCall != null && !Modifier.isAbstract(m.modifiers)) return superCall()
        if (replied) return returnValue(answer, t)
        if (returns.has(m.name)) return returnValue(decode(returns.get(m.name), emptyList()), t)
        if (superCall != null && callSuper && !Modifier.isAbstract(m.modifiers)) return superCall()
        return defaultFor(t)
      } catch (e: Throwable) {
        // Never an exception towards whoever called the listener (often the system).
        try { emit(JSONObject().put("type", "java").put("proxy", mine).put("method", m.name).put("error", "${e.javaClass.simpleName}: ${e.message ?: ""}")) } catch (_: Throwable) {}
        return defaultFor(t)
      }
    }

    val p: Any = if (base == null) {
      val loader = interfaces.firstOrNull { it.classLoader != null && it.classLoader !== Any::class.java.classLoader }?.classLoader
        ?: Bridge::class.java.classLoader
      Proxy.newProxyInstance(loader, interfaces.toTypedArray(), InvocationHandler { proxy, m, a -> handleCall(proxy, m, a, null) })
    } else {
      // A class: the subclass is written on the fly (dexmaker), in the code cache.
      val c = context() ?: throw IllegalStateException("no context")
      val cache = File(c.codeCacheDir, "mosaipy-proxy").apply { mkdirs() }
      val ctorArgs = decodeList(r.optJSONArray("constructorArgs"), emptyList())
      val ctorTypes = r.optJSONArray("constructorTypes")?.let { x -> List(x.length()) { classFor(x.getString(it)) } }
        ?: (base.declaredConstructors.filter { it.parameterTypes.size == ctorArgs.size }
          .maxByOrNull { score(it.parameterTypes, ctorArgs, false) }?.parameterTypes?.toList()
          ?: throw NoSuchMethodException("constructor of ${base.name} with ${ctorArgs.size} arguments"))
      var b = com.android.dx.stock.ProxyBuilder.forClass(base)
        .dexCache(cache)
        // A class from a loaded library: the subclass must see it from its own loader.
        .parentClassLoader(base.classLoader?.takeIf { it is dalvik.system.BaseDexClassLoader } ?: Bridge::class.java.classLoader)
        .handler(InvocationHandler { proxy, m, a ->
          handleCall(proxy, m, a) { com.android.dx.stock.ProxyBuilder.callSuper(proxy, m, *(a ?: emptyArray())) }
        })
      if (interfaces.isNotEmpty()) b = b.implementing(*interfaces.toTypedArray())
      if (ctorTypes.isNotEmpty()) b = b.constructorArgTypes(*ctorTypes.toTypedArray())
        .constructorArgValues(*adapt(ctorTypes.toTypedArray(), ctorArgs, false))
      b.build()
    }
    mine = handle(p)
    return p
  }

  /** A BroadcastReceiver for the given actions: every broadcast is a JS event. */
  private fun receiver(r: JSONObject): Any {
    val actions = r.getJSONArray("actions")
    val filter = IntentFilter()
    for (i in 0 until actions.length()) filter.addAction(actions.getString(i))
    r.optJSONArray("schemes")?.let { s -> for (i in 0 until s.length()) filter.addDataScheme(s.getString(i)) }
    r.optJSONArray("categories")?.let { s -> for (i in 0 until s.length()) filter.addCategory(s.getString(i)) }
    if (r.has("priority")) filter.priority = r.getInt("priority")
    // handles: Parcelable extras (UsbDevice, BluetoothDevice, Tag...) as objects.
    val handles = r.optBoolean("handles", false)
    val gen = generation
    var mine = -1
    val rv = object : BroadcastReceiver() {
      override fun onReceive(c: Context, intent: Intent) {
        if (gen != generation) return
        try {
          val extras = JSONObject()
          try {
            intent.extras?.let { b -> for (k in b.keySet()) try { extras.put(k, encode(@Suppress("DEPRECATION") b.get(k), handles)) } catch (_: Throwable) {} }
          } catch (_: Throwable) {}
          val ev = JSONObject().put("type", "broadcast").put("receiver", mine).put("action", intent.action ?: "")
            .put("data", intent.dataString ?: JSONObject.NULL).put("extras", extras)
          if (handles) ev.put("intent", encode(intent, true))
          emit(ev)
        } catch (_: Throwable) {}
      }
    }
    val c = context()?.applicationContext ?: throw IllegalStateException("no context")
    // The handle BEFORE registering: "sticky" broadcasts (battery) arrive immediately.
    mine = handle(rv)
    receivers[mine] = rv
    val permission = r.optString("permission", "").ifEmpty { null }
    if (android.os.Build.VERSION.SDK_INT >= 33) c.registerReceiver(rv, filter, permission, null, if (r.optBoolean("exported", false)) Context.RECEIVER_EXPORTED else Context.RECEIVER_NOT_EXPORTED)
    else c.registerReceiver(rv, filter, permission, null)
    return rv
  }

  // ------------------------------------------------------------------ libraries and threads

  /**
   * {paths: [.dex/.jar/.apk files], libraryPath?: .so folder} -> the ClassLoader. From
   * there the library's classes are found by name. From Android 14 the file must be
   * read-only: it is made so here.
   */
  private fun loadDex(r: JSONObject): ClassLoader {
    val c = context() ?: throw IllegalStateException("no context")
    val x = r.opt("paths") ?: r.opt("path")
    val paths = if (x is JSONArray) List(x.length()) { x.getString(it) } else listOf(x.toString())
    for (f in paths) {
      val file = File(f)
      if (!file.exists()) throw java.io.FileNotFoundException(f)
      file.setWritable(false, false)
      file.setReadOnly()
    }
    val optimized = File(c.codeCacheDir, "mosaipy-dex").apply { mkdirs() }
    val l = dalvik.system.DexClassLoader(paths.joinToString(File.pathSeparator), optimized.path,
      r.optString("libraryPath", "").ifEmpty { null }, Bridge::class.java.classLoader)
    loaders.add(l)
    return l
  }

  /** A request on its own thread: returns an id right away, then the event {type:"thread", id, v|error}. */
  private fun thread(r: JSONObject): Int {
    val inner = r.getJSONObject("request").toString()
    val id = nextId.getAndIncrement()
    val gen = generation
    val t = Thread({
      val out = JSONObject(runInner(inner, false))
      if (gen == generation) emit(out.put("type", "thread").put("id", id))
    }, "mosaipy-thread-$id")
    t.isDaemon = true
    t.start()
    return id
  }

  /**
   * Reads an InputStream (socket, Bluetooth, USB, process) on its own thread: events
   * {type:"stream", id, base64} and at the end {type:"stream", id, end:true[, error]}.
   * {op:"release", object:id} closes it. chunk = maximum bytes per event.
   */
  private fun stream(r: JSONObject, results: List<Any?>): Int {
    val f = target(r.opt("object"), results) as? InputStream ?: throw IllegalArgumentException("an InputStream is needed")
    val chunk = r.optInt("chunk", 8192).coerceIn(1, 1 shl 20)
    val text = r.optBoolean("text", false)
    val id = nextId.getAndIncrement()
    val gen = generation
    closeables[id] = f
    val t = Thread({
      val buf = ByteArray(chunk)
      var error: String? = null
      try {
        while (gen == generation && closeables.containsKey(id)) {
          val n = f.read(buf)
          if (n < 0) break
          if (n == 0) continue
          val ev = JSONObject().put("type", "stream").put("id", id)
          if (text) ev.put("text", String(buf, 0, n, Charsets.UTF_8)) else ev.put("base64", Base64.encodeToString(buf, 0, n, Base64.NO_WRAP))
          emit(ev)
        }
      } catch (e: Throwable) { if (closeables.containsKey(id)) error = "${e.javaClass.simpleName}: ${e.message ?: ""}" }
      closeables.remove(id)
      if (gen == generation) emit(JSONObject().put("type", "stream").put("id", id).put("end", true).apply { error?.let { put("error", it) } })
    }, "mosaipy-stream-$id")
    t.isDaemon = true
    t.start()
    return id
  }
}
