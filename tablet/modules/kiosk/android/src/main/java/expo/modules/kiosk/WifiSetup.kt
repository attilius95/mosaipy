package expo.modules.kiosk

import android.annotation.SuppressLint
import android.content.Context
import android.net.wifi.ScanResult
import android.net.wifi.WifiConfiguration
import android.net.wifi.WifiManager
import android.os.Build

/**
 * Choosing a Wi-Fi network from inside the app, for a screen not paired yet and without
 * network. Android's settings would let whoever stands in front of the tablet do much more
 * than pick a network (a screen lock, another Home app, the date): here they only get a list,
 * a password field and "Connect".
 *
 * From Android 10 only a Device Owner (or a system app) may add networks this way; before,
 * any app with CHANGE_WIFI_STATE. [canConfigure] says which case this is.
 */
@Suppress("DEPRECATION")
object WifiSetup {
  private fun manager(c: Context) = c.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager

  fun canConfigure(isDeviceOwner: Boolean) = isDeviceOwner || Build.VERSION.SDK_INT < 29

  /** The networks in range, strongest first, one entry per name. Starts a new scan for next time. */
  @SuppressLint("MissingPermission")
  fun scan(c: Context): List<Map<String, Any?>> {
    val w = manager(c)
    if (!w.isWifiEnabled) try { w.isWifiEnabled = true } catch (_: Throwable) {}
    try { w.startScan() } catch (_: Throwable) {}
    val current = try { w.connectionInfo?.ssid?.trim('"') } catch (_: Throwable) { null }
    val results = try { w.scanResults ?: emptyList() } catch (_: Throwable) { emptyList<ScanResult>() }
    return results
      .filter { !it.SSID.isNullOrBlank() }
      .groupBy { it.SSID }
      .map { (_, same) -> same.maxByOrNull { it.level }!! }
      .sortedByDescending { it.level }
      .take(40)
      .map {
        mapOf(
          "ssid" to it.SSID,
          "security" to security(it.capabilities ?: ""),
          "level" to WifiManager.calculateSignalLevel(it.level, 4),
          "connected" to (it.SSID == current),
        )
      }
  }

  private fun security(caps: String) = when {
    caps.contains("SAE") && !caps.contains("PSK") -> "wpa3"
    caps.contains("PSK") || caps.contains("SAE") -> "wpa"
    caps.contains("EAP") -> "enterprise"
    caps.contains("WEP") -> "wep"
    else -> "open"
  }

  /** Adds (or updates) the network and connects to it. Returns { ok, error? }. */
  @SuppressLint("MissingPermission")
  fun connect(c: Context, ssid: String, password: String, security: String): Map<String, Any?> {
    if (ssid.isBlank() || ssid.length > 32) return mapOf("ok" to false, "error" to "invalid network name")
    if (security == "enterprise") return mapOf("ok" to false, "error" to "enterprise networks are not supported here")
    val w = manager(c)
    if (!w.isWifiEnabled) try { w.isWifiEnabled = true } catch (_: Throwable) {}
    val quoted = "\"" + ssid.replace("\"", "") + "\""
    val conf = WifiConfiguration().apply {
      SSID = quoted
      when (security) {
        "open" -> allowedKeyManagement.set(WifiConfiguration.KeyMgmt.NONE)
        "wep" -> {
          allowedKeyManagement.set(WifiConfiguration.KeyMgmt.NONE)
          allowedAuthAlgorithms.set(WifiConfiguration.AuthAlgorithm.OPEN)
          allowedAuthAlgorithms.set(WifiConfiguration.AuthAlgorithm.SHARED)
          wepKeys[0] = if (Regex("^[0-9A-Fa-f]{10}$|^[0-9A-Fa-f]{26}$").matches(password)) password else "\"" + password + "\""
          wepTxKeyIndex = 0
        }
        "wpa3" -> {
          if (Build.VERSION.SDK_INT >= 29) allowedKeyManagement.set(WifiConfiguration.KeyMgmt.SAE)
          else allowedKeyManagement.set(WifiConfiguration.KeyMgmt.WPA_PSK)
          preSharedKey = "\"" + password + "\""
        }
        else -> {
          allowedKeyManagement.set(WifiConfiguration.KeyMgmt.WPA_PSK)
          preSharedKey = "\"" + password + "\""
        }
      }
    }
    if (security != "open" && security != "wep" && (password.length < 8 || password.length > 63)) {
      return mapOf("ok" to false, "error" to "the password must be 8 to 63 characters")
    }
    // A network with the same name already saved (by us, or before): updated, not doubled.
    val existing = try { w.configuredNetworks?.firstOrNull { it.SSID == quoted } } catch (_: Throwable) { null }
    val id = if (existing != null) {
      conf.networkId = existing.networkId
      val r = w.updateNetwork(conf)
      if (r == -1) { w.removeNetwork(existing.networkId); w.addNetwork(conf) } else r
    } else w.addNetwork(conf)
    if (id == -1) return mapOf("ok" to false, "error" to "Android refused the network")
    w.disconnect()
    val ok = w.enableNetwork(id, true)
    w.reconnect()
    return mapOf("ok" to ok, "error" to if (ok) null else "could not connect")
  }

  /** The network the tablet is connected to now (name), or null. */
  @SuppressLint("MissingPermission")
  fun current(c: Context): String? = try {
    val info = manager(c).connectionInfo
    if (info == null || info.networkId == -1) null else info.ssid?.trim('"')?.takeIf { it.isNotBlank() && it != "<unknown ssid>" }
  } catch (_: Throwable) { null }
}
