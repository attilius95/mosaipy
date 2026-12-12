package expo.modules.kiosk

import java.net.ConnectException
import java.net.InetSocketAddress
import java.net.NoRouteToHostException
import java.net.Socket
import java.net.SocketTimeoutException

/**
 * The local network seen up close, to find devices and services.
 *
 * React Native's fetch() only says "Network request failed", whether it's a closed port,
 * a service that doesn't speak HTTP (RTSP on 554) or an empty address. Here a real TCP
 * socket is opened and the cases are told apart: open, refused, nobody answers.
 */
object Network {
  private const val CRLF = "\r\n"

  fun tcp(host: String, port: Int, ms: Int): Map<String, Any> {
    val t0 = System.currentTimeMillis()
    val result = try {
      Socket().use { it.connect(InetSocketAddress(host, port), ms) }
      "open"
    } catch (e: ConnectException) {
      "refused"
    } catch (e: SocketTimeoutException) {
      "timeout"
    } catch (e: NoRouteToHostException) {
      "unreachable"
    } catch (e: Exception) {
      "error: ${e.message}"
    }
    return mapOf("result" to result, "ms" to (System.currentTimeMillis() - t0).toDouble())
  }

  /** The tablet's IPv4 addresses (Wi-Fi or cable), to know which network to scan. */
  fun localAddresses(): List<String> {
    val out = mutableListOf<String>()
    try {
      for (ni in java.net.NetworkInterface.getNetworkInterfaces()) {
        if (!ni.isUp || ni.isLoopback) continue
        for (a in ni.inetAddresses) {
          if (a is java.net.Inet4Address && !a.isLoopbackAddress) out.add(a.hostAddress ?: continue)
        }
      }
    } catch (_: Exception) {}
    return out
  }

  /**
   * Scan of a /24 network (prefix like "192.168.1"): for every address tries the given
   * ports, in parallel. Returns only the addresses where at least one port answered (open
   * or refused: in both cases there is a device there).
   */
  fun scan(prefix: String, ports: List<Int>, ms: Int): List<Map<String, Any>> {
    val pool = java.util.concurrent.Executors.newFixedThreadPool(64)
    val results = java.util.concurrent.ConcurrentHashMap<String, MutableMap<String, String>>()
    try {
      val jobs = mutableListOf<java.util.concurrent.Future<*>>()
      for (k in 1..254) {
        val ip = "$prefix.$k"
        for (p in ports) {
          jobs.add(pool.submit {
            val e = tcp(ip, p, ms)["result"] as String
            if (e == "open" || e == "refused") {
              results.getOrPut(ip) { java.util.concurrent.ConcurrentHashMap() }[p.toString()] = e
            }
          })
        }
      }
      for (j in jobs) try { j.get() } catch (_: Exception) {}
    } finally {
      pool.shutdown()
    }
    return results.entries
      .sortedBy { it.key.substringAfterLast('.').toIntOrNull() ?: 0 }
      .map { (ip, found) -> mapOf("ip" to ip, "ports" to found.filterValues { it == "open" }.keys.sortedBy { it.toInt() }) }
  }

  private fun md5(s: String): String =
    java.security.MessageDigest.getInstance("MD5").digest(s.toByteArray(Charsets.ISO_8859_1)).joinToString("") { "%02x".format(it) }

  private fun quoted(text: String, key: String): String {
    val m = Regex("$key=\"([^\"]*)\"").find(text)
    return m?.groupValues?.get(1) ?: ""
  }

  // Cameras (host:port) that asked for Digest since the app started.
  private val digestHosts = HashSet<String>()

  /**
   * Tries to get the description (DESCRIBE) of an RTSP stream with digest authentication,
   * trying the passwords one by one. Returns the first one that works and the SDP
   * description (codec and resolution), without ever sending the passwords to our server.
   */
  fun rtspProbe(host: String, port: Int, path: String, user: String, passwords: List<String>, ms: Int): Map<String, Any> {
    val url = "rtsp://$host:$port$path"
    for (pw in passwords) {
      try {
        Socket().use { s ->
          s.connect(InetSocketAddress(host, port), ms)
          s.soTimeout = ms
          val out = s.getOutputStream()
          val inp = s.getInputStream()
          fun send(text: String): String {
            out.write(text.toByteArray(Charsets.ISO_8859_1))
            out.flush()
            val buf = ByteArray(4096)
            val sb = StringBuilder()
            val end = System.currentTimeMillis() + ms
            while (System.currentTimeMillis() < end && !sb.contains(CRLF + CRLF)) {
              val n = try { inp.read(buf) } catch (_: SocketTimeoutException) { -1 }
              if (n <= 0) break
              sb.append(String(buf, 0, n, Charsets.ISO_8859_1))
            }
            return sb.toString()
          }
          val first = send("DESCRIBE $url RTSP/1.0${CRLF}CSeq: 1${CRLF}Accept: application/sdp${CRLF}User-Agent: Mosaipy$CRLF$CRLF")
          if (first.startsWith("RTSP/1.0 200")) {
            return mapOf("ok" to true, "index" to passwords.indexOf(pw), "sdp" to first, "auth" to "none")
          }
          if (!first.contains("401")) {
            return mapOf("ok" to false, "response" to first.take(400))
          }
          val realm = quoted(first, "realm")
          val nonce = quoted(first, "nonce")
          val digest = first.contains("Digest", true)
          // Basic sends the password as it is: only to a camera that asks for it, and never to
          // one that asked for Digest before (someone on the network answering in its place
          // would otherwise be handed every password tried).
          val origin = "$host:$port"
          if (digest) synchronized(digestHosts) { digestHosts.add(origin) }
          else if (!first.contains("Basic", true) || synchronized(digestHosts) { origin in digestHosts }) {
            return mapOf("ok" to false, "response" to first.take(400), "auth" to "refused")
          }
          val authorization = if (digest) {
            val ha1 = md5("$user:$realm:$pw")
            val ha2 = md5("DESCRIBE:$url")
            val resp = md5("$ha1:$nonce:$ha2")
            "Digest username=\"$user\", realm=\"$realm\", nonce=\"$nonce\", uri=\"$url\", response=\"$resp\""
          } else {
            "Basic " + android.util.Base64.encodeToString("$user:$pw".toByteArray(), android.util.Base64.NO_WRAP)
          }
          val second = send("DESCRIBE $url RTSP/1.0${CRLF}CSeq: 2${CRLF}Accept: application/sdp${CRLF}Authorization: $authorization${CRLF}User-Agent: Mosaipy$CRLF$CRLF")
          if (second.startsWith("RTSP/1.0 200")) {
            return mapOf("ok" to true, "index" to passwords.indexOf(pw), "sdp" to second, "auth" to if (digest) "digest" else "basic")
          }
        }
      } catch (e: Exception) {
        return mapOf("ok" to false, "error" to "${e.javaClass.simpleName}: ${e.message}")
      }
    }
    return mapOf("ok" to false, "exhausted" to true)
  }

  /** An RTSP question (OPTIONS, then DESCRIBE): the answer says whether there is an RTSP
   *  server and whether it asks for a password (401) or the path is right (200). */
  fun rtsp(host: String, port: Int, path: String, ms: Int): String {
    return try {
      Socket().use { s ->
        s.connect(InetSocketAddress(host, port), ms)
        s.soTimeout = ms
        val url = "rtsp://$host:$port$path"
        val question = "OPTIONS $url RTSP/1.0${CRLF}CSeq: 1${CRLF}User-Agent: Mosaipy$CRLF$CRLF" +
          "DESCRIBE $url RTSP/1.0${CRLF}CSeq: 2${CRLF}Accept: application/sdp${CRLF}User-Agent: Mosaipy$CRLF$CRLF"
        s.getOutputStream().write(question.toByteArray())
        val buf = ByteArray(4096)
        val sb = StringBuilder()
        val end = System.currentTimeMillis() + ms
        val input = s.getInputStream()
        while (System.currentTimeMillis() < end && sb.length < 4000) {
          val n = try { input.read(buf) } catch (_: SocketTimeoutException) { -1 }
          if (n <= 0) break
          sb.append(String(buf, 0, n, Charsets.ISO_8859_1))
          if (sb.contains("CSeq: 2")) break
        }
        sb.toString()
      }
    } catch (e: Exception) {
      "error: ${e.javaClass.simpleName}: ${e.message}"
    }
  }

  /**
   * The tablet's ARP table (IP -> MAC of the devices seen recently): useful to find again a
   * camera that changed address. It reads /proc/net/arp, which Android allows up to
   * Android 9; later it comes back empty.
   */
  fun arp(): List<Map<String, String>> {
    val out = mutableListOf<Map<String, String>>()
    try {
      java.io.File("/proc/net/arp").forEachLine { line ->
        val c = line.trim().split(Regex("\\s+"))
        if (c.size >= 4 && c[0].count { it == '.' } == 3 && c[3] != "00:00:00:00:00:00" && c[3].count { it == ':' } == 5) {
          out.add(mapOf("ip" to c[0], "mac" to c[3].lowercase()))
        }
      }
    } catch (e: Exception) {}
    return out
  }
}
