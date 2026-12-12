package expo.modules.kiosk

import android.content.Context
import android.net.wifi.WifiManager
import android.util.Base64
import com.facebook.react.modules.network.OkHttpClientProvider
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

/**
 * The network without limits, to talk to any local device or service:
 *  - http: every method and header, text or binary body, Basic and DIGEST (cameras, NVRs,
 *    routers), self-signed certificates on request, text or base64 response;
 *  - udp: send and listen, broadcast and multicast (SSDP/UPnP discovery, mDNS,
 *    Wake-on-LAN, smart bulbs and plugs);
 *  - tcp: raw send and reply (projectors, amplifiers, control units, printers).
 * All in JSON, off the main thread (AsyncFunction).
 */
object OpenNetwork {
  /**
   * Devices (scheme://host:port) that asked for Digest: no Basic to them over http afterwards.
   * Kept on the tablet (load), so a restart doesn't forget them: whoever pretends to be the
   * camera after a reboot doesn't get the password in the clear either.
   */
  private val digestHosts = HashSet<String>()
  private var digestPrefs: android.content.SharedPreferences? = null
  fun load(context: android.content.Context) {
    try {
      val p = context.getSharedPreferences("mosaipy.network", android.content.Context.MODE_PRIVATE)
      synchronized(digestHosts) { digestPrefs = p; digestHosts.addAll(p.getStringSet("digestHosts", emptySet()) ?: emptySet()) }
    } catch (_: Throwable) {}
  }
  private fun rememberDigest(origin: String) = synchronized(digestHosts) {
    if (digestHosts.add(origin) && digestHosts.size <= 500) {
      try { digestPrefs?.edit()?.putStringSet("digestHosts", HashSet(digestHosts))?.apply() } catch (_: Throwable) {}
    }
  }
  var emit: (JSONObject) -> Unit = {}
  private val nextId = java.util.concurrent.atomic.AtomicInteger(1)
  private val sockets = java.util.concurrent.ConcurrentHashMap<Int, okhttp3.WebSocket>()

  /** The app's client: on Android 5-7.0 it has the modern roots (Certificates.kt). */
  private fun client(insecure: Boolean): OkHttpClient = if (insecure) trustAll else OkHttpClientProvider.getOkHttpClient()

  fun reset() {
    for ((_, w) in sockets) try { w.cancel() } catch (_: Throwable) {}
    sockets.clear()
  }

  /**
   * {url (ws:// or wss://), headers{}, protocols[], ignoreCertificates, pingMs} -> id.
   * Events {type:"ws", id, state:"open"|"message"|"closed"|"error", text|base64, code}.
   */
  fun ws(json: String): Int {
    val o = JSONObject(json)
    val id = nextId.getAndIncrement()
    val c = client(o.optBoolean("ignoreCertificates", false)).newBuilder()
      .pingInterval(o.optLong("pingMs", 20000), TimeUnit.MILLISECONDS)
      .readTimeout(0, TimeUnit.MILLISECONDS)
      .build()
    val b = Request.Builder().url(o.getString("url").replaceFirst(Regex("^ws", RegexOption.IGNORE_CASE), "http"))
    o.optJSONObject("headers")?.let { h -> for (k in h.keys()) b.header(k, h.getString(k)) }
    o.optJSONArray("protocols")?.let { a -> if (a.length() > 0) b.header("Sec-WebSocket-Protocol", List(a.length()) { a.getString(it) }.joinToString(", ")) }
    fun ev(state: String) = JSONObject().put("type", "ws").put("id", id).put("state", state)
    val w = c.newWebSocket(b.build(), object : okhttp3.WebSocketListener() {
      override fun onOpen(s: okhttp3.WebSocket, r: okhttp3.Response) { emit(ev("open").put("protocol", r.header("Sec-WebSocket-Protocol") ?: "")) }
      override fun onMessage(s: okhttp3.WebSocket, text: String) { emit(ev("message").put("text", text)) }
      override fun onMessage(s: okhttp3.WebSocket, bytes: okio.ByteString) { emit(ev("message").put("base64", bytes.base64())) }
      override fun onClosing(s: okhttp3.WebSocket, code: Int, reason: String) { try { s.close(code, null) } catch (_: Throwable) {} }
      override fun onClosed(s: okhttp3.WebSocket, code: Int, reason: String) { sockets.remove(id); emit(ev("closed").put("code", code).put("reason", reason)) }
      override fun onFailure(s: okhttp3.WebSocket, e: Throwable, r: okhttp3.Response?) {
        sockets.remove(id)
        emit(ev("error").put("error", "${e.javaClass.simpleName}: ${e.message ?: ""}").put("code", r?.code ?: 0))
      }
    })
    sockets[id] = w
    return id
  }

  fun wsSend(id: Int, data: String, base64: Boolean): Boolean {
    val w = sockets[id] ?: return false
    return if (base64) w.send(okio.ByteString.of(*Base64.decode(data, Base64.DEFAULT))) else w.send(data)
  }

  fun wsClose(id: Int, code: Int, reason: String): Boolean {
    val w = sockets.remove(id) ?: return false
    return try { w.close(if (code in 1000..4999) code else 1000, reason.ifEmpty { null }) } catch (_: Throwable) { w.cancel(); true }
  }
  private fun body(o: JSONObject): ByteArray? = when {
    o.has("base64") -> Base64.decode(o.getString("base64"), Base64.DEFAULT)
    o.has("text") -> o.getString("text").toByteArray(Charsets.UTF_8)
    o.has("body") -> o.getString("body").toByteArray(Charsets.UTF_8)
    else -> null
  }

  private fun response(b: ByteArray, mode: String, set: java.nio.charset.Charset = Charsets.UTF_8): Pair<String, Any> =
    if (mode == "base64") "base64" to Base64.encodeToString(b, Base64.NO_WRAP) else "text" to String(b, set)

  private val acceptAll = object : X509TrustManager {
    override fun checkClientTrusted(c: Array<X509Certificate>, a: String) {}
    override fun checkServerTrusted(c: Array<X509Certificate>, a: String) {}
    override fun getAcceptedIssuers(): Array<X509Certificate> = arrayOf()
  }
  private val trustAllSsl: SSLContext by lazy { SSLContext.getInstance("TLS").apply { init(null, arrayOf(acceptAll), SecureRandom()) } }

  private val trustAll: OkHttpClient by lazy {
    OkHttpClientProvider.getOkHttpClient().newBuilder()
      .sslSocketFactory(trustAllSsl.socketFactory, acceptAll)
      .hostnameVerifier { _, _ -> true }
      .build()
  }

  /**
   * {url, method, headers{}, text|base64, type (content-type), ms, user, password,
   *  ignoreCertificates, response: "text"|"base64", followRedirects}
   * -> {status, headers{}, text|base64, ms} or {status: 0, error}
   */
  fun http(json: String): String {
    val o = JSONObject(json)
    val t0 = System.currentTimeMillis()
    return try {
      val ms = o.optLong("ms", 15000)
      val base = client(o.optBoolean("ignoreCertificates", false))
      // callTimeout: even an endless stream (MJPEG, radio, SSE) is closed in time.
      val client = base.newBuilder()
        .connectTimeout(ms, TimeUnit.MILLISECONDS).readTimeout(ms, TimeUnit.MILLISECONDS).writeTimeout(ms, TimeUnit.MILLISECONDS)
        .callTimeout(o.optLong("totalMs", ms * 4), TimeUnit.MILLISECONDS)
        .followRedirects(o.optBoolean("followRedirects", true))
        .build()
      val url = o.getString("url")
      val method = o.optString("method", if (body(o) != null) "POST" else "GET").uppercase()
      val user = o.optString("user", "")
      val password = o.optString("password", "")
      fun request(authorization: String?): Request {
        val b = Request.Builder().url(url)
        o.optJSONObject("headers")?.let { h -> for (k in h.keys()) b.header(k, h.getString(k)) }
        if (authorization != null) b.header("Authorization", authorization)
        val data = body(o)
        val type = o.optString("type", "application/octet-stream").toMediaTypeOrNull()
        b.method(method, data?.toRequestBody(type) ?: if (method in listOf("POST", "PUT", "PATCH")) ByteArray(0).toRequestBody(type) else null)
        return b.build()
      }
      var r = client.newCall(request(null)).execute()
      if (r.code == 401 && user.isNotEmpty()) {
        val challenges = r.headers("WWW-Authenticate")
        // Among several Digest challenges, prefer the one we can do (MD5, then SHA-256).
        val digests = challenges.filter { it.trim().startsWith("Digest", true) }
        val digest = digests.firstOrNull { !it.contains("algorithm", true) || Regex("algorithm=\"?MD5\"?(,|\\s|$)", RegexOption.IGNORE_CASE).containsMatchIn(it) }
          ?: digests.firstOrNull { it.contains("SHA-256", true) } ?: digests.firstOrNull()
        // The password answers the address the mini app named, never the end of a redirect.
        val u = url.toHttpUrlOrNull() ?: r.request.url
        val origin = "${u.scheme}://${u.host}:${u.port}"
        val basicOffered = challenges.any { it.trim().startsWith("Basic", true) }
        if (digest != null) rememberDigest(origin)
        val auth = when {
          digest != null -> digest(digest, method, u.encodedPath + (u.encodedQuery?.let { "?$it" } ?: ""), user, password)
          // Basic sends the password as it is: only if asked for, and never over http to a
          // device that asked for Digest before (someone on the network pretending to be it).
          !basicOffered -> null
          u.scheme == "http" && synchronized(digestHosts) { origin in digestHosts } -> null
          else -> "Basic " + Base64.encodeToString("$user:$password".toByteArray(), Base64.NO_WRAP)
        }
        // No answer we may give: the 401 goes back to the mini app as it is.
        if (auth != null) {
          r.close()
          r = client.newCall(request(auth)).execute()
        }
      }
      r.use { x ->
        val max = o.optLong("maxBytes", 50L * 1024 * 1024)
        val out = java.io.ByteArrayOutputStream()
        var truncated = false
        x.body?.byteStream()?.use { input ->
          val buf = ByteArray(65536)
          while (true) {
            val n = input.read(buf); if (n < 0) break
            if (out.size() + n > max) { out.write(buf, 0, (max - out.size()).toInt()); truncated = true; break }
            out.write(buf, 0, n)
          }
        }
        val h = JSONObject()
        val all = JSONObject()
        for (k in x.headers.names()) {
          h.put(k.lowercase(), x.headers(k).joinToString(", "))
          all.put(k.lowercase(), JSONArray(x.headers(k)))
        }
        val set = try { x.body?.contentType()?.charset(Charsets.UTF_8) ?: Charsets.UTF_8 } catch (_: Exception) { Charsets.UTF_8 }
        val (key, value) = response(out.toByteArray(), o.optString("response", "text"), set)
        JSONObject().put("status", x.code).put("headers", h).put("allHeaders", all).put(key, value)
          .put("truncated", truncated).put("url", x.request.url.toString()).put("ms", System.currentTimeMillis() - t0).toString()
      }
    } catch (e: Exception) {
      JSONObject().put("status", 0).put("error", "${e.javaClass.simpleName}: ${e.message ?: ""}").put("ms", System.currentTimeMillis() - t0).toString()
    }
  }

  private fun sha256(s: String) = MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }
  private fun md5(s: String) = MessageDigest.getInstance("MD5").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }

  private fun digest(challenge: String, method: String, uri: String, user: String, password: String): String {
    val p = Regex("(\\w+)=(\"([^\"]*)\"|([^,\\s]+))").findAll(challenge.substringAfter(' ')).associate {
      it.groupValues[1].lowercase() to (it.groupValues[3].ifEmpty { it.groupValues[4] })
    }
    val realm = p["realm"] ?: ""
    val nonce = p["nonce"] ?: ""
    val qop = p["qop"]?.split(',')?.map { it.trim() }?.firstOrNull { it == "auth" }
    val algorithm = (p["algorithm"] ?: "MD5").uppercase()
    val h: (String) -> String = if (algorithm.startsWith("SHA-256")) { x -> sha256(x) } else { x -> md5(x) }
    val cnonce = md5(System.nanoTime().toString()).take(16)
    val nc = "00000001"
    var ha1 = h("$user:$realm:$password")
    if (algorithm.endsWith("-SESS")) ha1 = h("$ha1:$nonce:$cnonce")
    val ha2 = h("$method:$uri")
    val resp = if (qop != null) h("$ha1:$nonce:$nc:$cnonce:$qop:$ha2") else h("$ha1:$nonce:$ha2")
    val sb = StringBuilder("Digest username=\"$user\", realm=\"$realm\", nonce=\"$nonce\", uri=\"$uri\", response=\"$resp\"")
    p["opaque"]?.let { sb.append(", opaque=\"$it\"") }
    p["algorithm"]?.let { sb.append(", algorithm=$it") }
    if (qop != null) sb.append(", qop=$qop, nc=$nc, cnonce=\"$cnonce\"")
    return sb.toString()
  }

  /**
   * {host, port, text|base64, broadcast, group (multicast), localPort, listenMs,
   *  max, repeat, response} -> {replies: [{from, port, text|base64}]}
   */
  fun udp(context: Context, json: String): String {
    val o = JSONObject(json)
    val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
    val multicastLock = wifi?.createMulticastLock("mosaipy")?.apply { setReferenceCounted(false); acquire() }
    val group = o.optString("group", "")
    val s: DatagramSocket = if (group.isNotEmpty()) MulticastSocket(null as java.net.SocketAddress?) else DatagramSocket(null as java.net.SocketAddress?)
    val replies = JSONArray()
    try {
      s.reuseAddress = true
      s.bind(InetSocketAddress(o.optInt("localPort", 0)))
      s.broadcast = o.optBoolean("broadcast", false)
      if (s is MulticastSocket && group.isNotEmpty()) s.joinGroup(InetAddress.getByName(group))
      body(o)?.let { d ->
        val repeat = o.optInt("repeat", 1).coerceIn(1, 10)
        repeat(repeat) { s.send(DatagramPacket(d, d.size, InetAddress.getByName(o.getString("host")), o.getInt("port"))) }
      }
      val listen = o.optLong("listenMs", 0)
      val max = o.optInt("max", 100)
      val end = System.currentTimeMillis() + listen
      val buf = ByteArray(65535)
      while (listen > 0 && replies.length() < max) {
        val left = end - System.currentTimeMillis()
        if (left <= 0) break
        s.soTimeout = left.toInt().coerceAtLeast(1)
        val p = DatagramPacket(buf, buf.size)
        try { s.receive(p) } catch (_: SocketTimeoutException) { break }
        val (k, v) = response(p.data.copyOf(p.length), o.optString("response", "text"))
        replies.put(JSONObject().put("from", p.address.hostAddress).put("port", p.port).put(k, v))
      }
      return JSONObject().put("replies", replies).toString()
    } catch (e: Exception) {
      return JSONObject().put("replies", replies).put("error", "${e.javaClass.simpleName}: ${e.message ?: ""}").toString()
    } finally {
      try { s.close() } catch (_: Exception) {}
      try { multicastLock?.release() } catch (_: Exception) {}
    }
  }

  /**
   * {host, port, text|base64, ms, waitMs (how long to listen for the reply), end
   *  (text that ends the reply, e.g. "\r\n"), tls, response} -> {text|base64} | {error}
   */
  fun tcp(json: String): String {
    val o = JSONObject(json)
    val ms = o.optInt("ms", 4000)
    return try {
      val plain = Socket()
      val s: Socket = try {
        plain.connect(InetSocketAddress(o.getString("host"), o.getInt("port")), ms)
        plain.soTimeout = ms
        if (o.optBoolean("tls", false)) {
          val factory = if (o.optBoolean("ignoreCertificates", false)) trustAllSsl.socketFactory
            else (Certificates.tlsSocketFactory ?: javax.net.ssl.SSLSocketFactory.getDefault() as javax.net.ssl.SSLSocketFactory)
          val ignore = o.optBoolean("ignoreCertificates", false)
          (factory.createSocket(plain, o.getString("host"), o.getInt("port"), true) as javax.net.ssl.SSLSocket).apply {
            soTimeout = ms
            startHandshake()
            // A plain SSLSocket checks the chain but not the name: without this any valid
            // certificate, for any domain, would be accepted.
            if (!ignore && !javax.net.ssl.HttpsURLConnection.getDefaultHostnameVerifier().verify(o.getString("host"), session)) {
              close()
              throw javax.net.ssl.SSLPeerUnverifiedException("certificate is not for ${o.getString("host")}")
            }
          }
        } else plain
      } catch (e: Exception) { try { plain.close() } catch (_: Exception) {}; throw e }
      s.use {
        body(o)?.let { d -> s.getOutputStream().write(d); s.getOutputStream().flush() }
        val wait = o.optLong("waitMs", 1500)
        val endText = o.optString("end", "").toByteArray()
        val out = java.io.ByteArrayOutputStream()
        val deadline = System.currentTimeMillis() + wait
        val buf = ByteArray(8192)
        while (wait > 0) {
          val left = deadline - System.currentTimeMillis()
          if (left <= 0) break
          s.soTimeout = left.toInt().coerceAtLeast(1)
          val n = try { s.getInputStream().read(buf) } catch (_: SocketTimeoutException) { break }
          if (n < 0) break
          out.write(buf, 0, n)
          if (endText.isNotEmpty() && out.toByteArray().let { b -> b.size >= endText.size && b.copyOfRange(b.size - endText.size, b.size).contentEquals(endText) }) break
          if (out.size() > 4_000_000) break
        }
        val (k, v) = response(out.toByteArray(), o.optString("response", "text"))
        JSONObject().put(k, v).toString()
      }
    } catch (e: Exception) {
      JSONObject().put("error", "${e.javaClass.simpleName}: ${e.message ?: ""}").toString()
    }
  }

  /** The Wi-Fi in use: name, signal, speed, IP (the name needs location from Android 8). */
  @Suppress("DEPRECATION")
  fun wifi(context: Context): Map<String, Any?> {
    val w = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return emptyMap()
    val i = w.connectionInfo ?: return mapOf("enabled" to w.isWifiEnabled)
    val ip = i.ipAddress
    return mapOf(
      "enabled" to w.isWifiEnabled, "ssid" to i.ssid?.trim('"'), "bssid" to i.bssid, "rssi" to i.rssi,
      "level" to WifiManager.calculateSignalLevel(i.rssi, 5), "mbps" to i.linkSpeed,
      "ip" to "${ip and 0xff}.${ip shr 8 and 0xff}.${ip shr 16 and 0xff}.${ip shr 24 and 0xff}",
    )
  }
}
