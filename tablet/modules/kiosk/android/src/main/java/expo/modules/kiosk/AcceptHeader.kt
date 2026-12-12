package expo.modules.kiosk

import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import javax.net.SocketFactory

/**
 * Media3 sends DESCRIBE without "Accept: application/sdp". The RTSP standard expects it, and
 * some RTSP servers (for example those that identify as "rtsp_demo") require it: without
 * it they answer "406 Not Acceptable" and the video doesn't start. Verified by comparing,
 * line by line, Media3's request with the one from our test code, which the server accepts.
 *
 * Here, on the player's connection, the line is added to every DESCRIBE without Accept.
 * Everything else passes through as is: Media3 writes each RTSP message with a single
 * write(), and the video arrives on the other side (InputStream), which is not touched.
 */
class AcceptHeaderSocketFactory : SocketFactory() {
  override fun createSocket(): Socket = AcceptHeaderSocket()
  override fun createSocket(host: String, port: Int): Socket = AcceptHeaderSocket().apply { connect(InetSocketAddress(host, port)) }
  override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
    AcceptHeaderSocket().apply { bind(InetSocketAddress(localHost, localPort)); connect(InetSocketAddress(host, port)) }
  override fun createSocket(host: InetAddress, port: Int): Socket = AcceptHeaderSocket().apply { connect(InetSocketAddress(host, port)) }
  override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket =
    AcceptHeaderSocket().apply { bind(InetSocketAddress(localAddress, localPort)); connect(InetSocketAddress(address, port)) }
}

class AcceptHeaderSocket : Socket() {
  private var output: OutputStream? = null
  @Synchronized
  override fun getOutputStream(): OutputStream {
    val o = output ?: AcceptHeaderStream(super.getOutputStream())
    output = o
    return o
  }
}

private class AcceptHeaderStream(private val out: OutputStream) : OutputStream() {
  override fun write(b: Int) = out.write(b)

  override fun write(b: ByteArray, off: Int, len: Int) {
    if (len > 9 && b[off] == 'D'.code.toByte()) {
      val text = String(b, off, len, Charsets.ISO_8859_1)
      val end = text.indexOf("\r\n\r\n")
      if (text.startsWith("DESCRIBE ") && end > 0 && !text.substring(0, end).contains("\nAccept:", ignoreCase = true)) {
        val patched = text.substring(0, end) + "\r\nAccept: application/sdp" + text.substring(end)
        out.write(patched.toByteArray(Charsets.ISO_8859_1))
        return
      }
    }
    out.write(b, off, len)
  }

  override fun flush() = out.flush()
  override fun close() = out.close()
}
