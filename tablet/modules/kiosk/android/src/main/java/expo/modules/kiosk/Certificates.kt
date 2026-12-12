package expo.modules.kiosk

import android.content.Context
import android.os.Build
import com.facebook.react.modules.network.OkHttpClientProvider
import java.security.KeyStore
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * The root certificates old Android doesn't know.
 *
 * Up to Android 7.1 (API 25) the system lacks ISRG Root X1, the Let's Encrypt root:
 * hub.mosaipy.com and most of today's web look "untrusted", and fetch() fails without a
 * useful message. Here OkHttp (which is what fetch() uses in React Native) gets a store
 * with the system roots (not the ones a user added) PLUS four modern roots (ISRG X1/X2,
 * GTS R1/R4), read from res/raw. A site the system's own roots accepted is still accepted.
 *
 * On Android 7.1.1 and later it does nothing: the system already has them.
 * It is called from MainApplication.onCreate (added by plugins/certificates.js of the
 * Android 5 APK), before React Native creates its first HTTP client. The file lives in
 * tablet/ and apk.sh copies it: the modern APK (Android 7.1+) doesn't call it and doesn't need it.
 */
object Certificates {
  private val ROOTS = arrayOf("root_isrg_x1", "root_isrg_x2", "root_gts_r1", "root_gts_r4")

  /** The same roots for hand-made TLS sockets (OpenNetwork.tcp); null = the system ones. */
  @JvmStatic var tlsSocketFactory: javax.net.ssl.SSLSocketFactory? = null

  @JvmStatic
  fun install(context: Context) {
    // Android 7.1.0 is API 25 too and lacks ISRG Root X1: up to and including API 25.
    if (Build.VERSION.SDK_INT >= 26) return
    try {
      val store = KeyStore.getInstance(KeyStore.getDefaultType())
      store.load(null, null)

      // The system ones first, and only those: before Android 7 the default trust also takes
      // the CA certificates a user installed, and with one of those anyone holding the tablet
      // could pose as the server. AndroidCAStore names them "system:..." and "user:...".
      val ca = KeyStore.getInstance("AndroidCAStore")
      ca.load(null, null)
      for (alias in ca.aliases().toList()) {
        if (!alias.startsWith("system:")) continue
        val c = ca.getCertificate(alias) as? X509Certificate ?: continue
        store.setCertificateEntry(alias, c)
      }

      // Then ours.
      addOurs(context, store)
      use(context, store)
    } catch (e: Exception) {
      android.util.Log.e("Mosaipy", "system root certificates not read: only Mosaipy's own", e)
      // Never back to the default trust: before Android 7 it also takes the certificates a
      // user installed. Our roots alone (enough for the server); if even those fail, an
      // empty store, and no https until the next start.
      try {
        val store = KeyStore.getInstance(KeyStore.getDefaultType())
        store.load(null, null)
        try { addOurs(context, store) } catch (_: Exception) {}
        use(context, store)
      } catch (e2: Exception) {
        android.util.Log.e("Mosaipy", "root certificates not installed", e2)
      }
    }
  }

  private fun addOurs(context: Context, store: KeyStore) {
    val factory = CertificateFactory.getInstance("X.509")
    for (name in ROOTS) {
      val id = context.resources.getIdentifier(name, "raw", context.packageName)
      if (id == 0) continue
      context.resources.openRawResource(id).use { input ->
        store.setCertificateEntry(name, factory.generateCertificate(input) as X509Certificate)
      }
    }
  }

  private fun use(context: Context, store: KeyStore) {
    val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
    tmf.init(store)
    val trust = tmf.trustManagers.filterIsInstance<X509TrustManager>().first()
    val ssl = SSLContext.getInstance("TLS")
    ssl.init(null, arrayOf(trust), null)

    tlsSocketFactory = ssl.socketFactory
    // Also HttpsURLConnection, MediaPlayer over https and whatever the mini app opens through the bridge.
    try { SSLContext.setDefault(ssl) } catch (_: Exception) {}
    try { javax.net.ssl.HttpsURLConnection.setDefaultSSLSocketFactory(ssl.socketFactory) } catch (_: Exception) {}

    OkHttpClientProvider.setOkHttpClientFactory {
      OkHttpClientProvider.createClientBuilder(context.applicationContext)
        .sslSocketFactory(ssl.socketFactory, trust)
        .build()
    }
  }
}
