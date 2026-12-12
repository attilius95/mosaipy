package expo.modules.kiosk

import android.util.Base64
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * An ONVIF call (SOAP 1.2) with WS-Security UsernameToken digest: that's how motorised
 * cameras (PTZ: pan, tilt, zoom) of almost every brand are controlled. The mini app writes
 * the SOAP body; here the envelope and signature are added, which need SHA-1 and Base64
 * (that Hermes on Android 5 doesn't have). User and password come from the tablet's storage
 * and go only to the camera, on the local network.
 */
object Onvif {
  private val random = SecureRandom()

  fun call(url: String, user: String, password: String, body: String, ms: Int): Map<String, Any> {
    val nonce = ByteArray(16).also { random.nextBytes(it) }
    val format = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
    val created = format.format(Date())
    val sha = MessageDigest.getInstance("SHA-1")
    sha.update(nonce)
    sha.update(created.toByteArray(Charsets.UTF_8))
    sha.update(password.toByteArray(Charsets.UTF_8))
    val digest = Base64.encodeToString(sha.digest(), Base64.NO_WRAP)
    val nonce64 = Base64.encodeToString(nonce, Base64.NO_WRAP)
    val security = if (user.isEmpty()) "" else
      "<s:Header><Security s:mustUnderstand=\"1\" xmlns=\"http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd\">" +
      "<UsernameToken><Username>${xml(user)}</Username>" +
      "<Password Type=\"http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest\">$digest</Password>" +
      "<Nonce EncodingType=\"http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary\">$nonce64</Nonce>" +
      "<Created xmlns=\"http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd\">$created</Created>" +
      "</UsernameToken></Security></s:Header>"
    val envelope = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>" +
      "<s:Envelope xmlns:s=\"http://www.w3.org/2003/05/soap-envelope\" " +
      "xmlns:tds=\"http://www.onvif.org/ver10/device/wsdl\" xmlns:trt=\"http://www.onvif.org/ver10/media/wsdl\" " +
      "xmlns:tptz=\"http://www.onvif.org/ver20/ptz/wsdl\" xmlns:tt=\"http://www.onvif.org/ver10/schema\">" +
      security + "<s:Body>" + body + "</s:Body></s:Envelope>"
    var c: HttpURLConnection? = null
    return try {
      c = URL(url).openConnection() as HttpURLConnection
      c.connectTimeout = ms
      c.readTimeout = ms
      c.requestMethod = "POST"
      c.doOutput = true
      c.setRequestProperty("Content-Type", "application/soap+xml; charset=utf-8")
      val data = envelope.toByteArray(Charsets.UTF_8)
      c.setFixedLengthStreamingMode(data.size)
      c.outputStream.use { it.write(data) }
      val status = c.responseCode
      val stream = if (status in 200..299) c.inputStream else c.errorStream
      val text = stream?.bufferedReader()?.use { it.readText() } ?: ""
      mapOf("status" to status, "text" to text.take(64000))
    } catch (e: Exception) {
      mapOf("status" to 0, "text" to "", "error" to "${e.javaClass.simpleName}: ${e.message ?: ""}")
    } finally {
      c?.disconnect()
    }
  }

  private fun xml(s: String) = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
}
