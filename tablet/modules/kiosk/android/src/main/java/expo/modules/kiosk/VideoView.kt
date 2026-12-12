package expo.modules.kiosk

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Matrix
import android.graphics.Outline
import android.graphics.RectF
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.TextureView
import android.view.View
import android.view.ViewOutlineProvider
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.VideoSize
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.rtsp.RtspMediaSource
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import com.facebook.react.modules.network.OkHttpClientProvider
import org.json.JSONObject
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

/**
 * The mini apps' video player (<Video>): Media3 (ExoPlayer) for every source, and the
 * tablet's camera.
 *
 * For live RTSP streams:
 *  - TCP and not UDP: Wi-Fi networks lose UDP packets, and a broken-up picture is worse
 *    than a picture half a second late (UDP with params.udp);
 *  - small buffers: live, "now" matters, not the smoothness of a film;
 *  - if the stream drops it retries on its own (params.retry / retryMs).
 * User and password can be in the URL (rtsp://user:password@host:port/path): Media3 uses
 * them for digest authentication.
 *
 * Frame analysis, all on the tablet:
 *  - "motion": twice a second a tiny frame (64x36, grey) is taken and compared with the
 *    previous one. How much of the picture changed ("level", 0..1) and where (the box
 *    x,y,w,h, fractions of the video) goes to the mini app with onMotion.
 *    All on the tablet: no frame leaves it.
 *  - "follow": digital zoom that moves smoothly towards the motion and goes back when
 *    everything has been still for a few seconds.
 *
 * The same view shows ANY video (DASH .mpd too):
 *  - rtsp://...            live RTSP (TCP; UDP with params.udp)
 *  - http(s)://... .m3u8   HLS (live, TV), progressive .mp4/.webm/.mp3
 *  - /path/file.mp4        files downloaded with mosaipy.files
 *  - camera://back | camera://front   the tablet's camera
 * with audio (audio/volume props), loop, pause, manual zoom and every number of the
 * detection adjustable from JSON (params prop): no fixed number that needs a new APK.
 */
class VideoView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onStatus by EventDispatcher()
  private val onMotion by EventDispatcher()
  private val onSnapshot by EventDispatcher()
  private val playerView = PlayerView(context).apply {
    useController = false
    resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
    setShutterBackgroundColor(android.graphics.Color.BLACK)
    setKeepContentOnPlayerReset(true)
  }
  private var player: ExoPlayer? = null
  private var url: String? = null
  private var fill = false
  private val mainHandler = Handler(Looper.getMainLooper())
  // With "circle", "motion" or "follow" a TextureView is used instead of the PlayerView
  // (which uses a SurfaceView: Android can neither clip it nor read its frames).
  private var circle = false
  private var motion = false
  private var follow = false
  private var threshold = 0.015f
  private var texture: TextureView? = null
  private var audio = false
  private var volume = 1f
  private var loop = false
  private var paused = false
  private var params = JSONObject()
  private var camera: android.hardware.Camera? = null
  private fun number(k: String, d: Double) = params.optDouble(k, d)
  private var videoW = 0
  private var videoH = 0
  private val retry = Runnable { start() }
  private var name: String? = null

  fun setName(n: String?) {
    name?.let { if (live[it] === this) live.remove(it) }
    name = n?.ifEmpty { null }
    name?.let { live[it] = this }
  }

  companion object {
    private val live = java.util.concurrent.ConcurrentHashMap<String, VideoView>()
    private val main = Handler(Looper.getMainLooper())

    /** {action: "status"|"seek"|"pause"|"resume"|"speed"|"volume"|"restart", ms, value} on the video with the given name. */
    fun command(name: String, json: String): Map<String, Any?> {
      val v = live[name] ?: return mapOf("error" to "no video named $name")
      val o = if (json.isBlank()) org.json.JSONObject() else org.json.JSONObject(json)
      var out: Map<String, Any?> = emptyMap()
      val done = java.util.concurrent.CountDownLatch(1)
      main.post {
        try { out = v.run(o) } catch (e: Throwable) { out = mapOf("error" to (e.message ?: e.javaClass.simpleName)) }
        done.countDown()
      }
      done.await(5, java.util.concurrent.TimeUnit.SECONDS)
      return out
    }
  }

  private fun run(o: org.json.JSONObject): Map<String, Any?> {
    val p = player
    when (o.optString("action", "status")) {
      "seek" -> p?.seekTo(o.optLong("ms", 0))
      "pause" -> { paused = true; p?.playWhenReady = false }
      "resume" -> { paused = false; p?.playWhenReady = true }
      "speed" -> p?.setPlaybackSpeed(o.optDouble("value", 1.0).toFloat())
      "volume" -> { volume = o.optDouble("value", 1.0).toFloat(); if (audio) p?.volume = volume }
      "restart" -> start()
    }
    if (p == null) return mapOf("state" to if (camera != null) "camera" else "idle")
    return mapOf(
      "ms" to p.currentPosition.toDouble(),
      "duration" to (if (p.duration == C.TIME_UNSET) -1.0 else p.duration.toDouble()),
      "bufferMs" to p.bufferedPosition.toDouble(),
      "playing" to p.isPlaying,
      "state" to when (p.playbackState) { Player.STATE_BUFFERING -> "buffering"; Player.STATE_READY -> "ready"; Player.STATE_ENDED -> "ended"; else -> "idle" },
      "width" to videoW, "height" to videoH,
    )
  }

  init {
    addView(playerView, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
  }

  fun setUrl(next: String?) {
    if (next == url) return
    url = next
    start()
  }

  fun setCircle(on: Boolean) {
    if (on == circle) return
    circle = on
    if (on) {
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(v: View, o: Outline) { o.setOval(0, 0, v.width, v.height) }
      }
      clipToOutline = true
    } else {
      outlineProvider = ViewOutlineProvider.BACKGROUND
      clipToOutline = false
    }
    updateSurface()
  }

  fun setMotion(on: Boolean) {
    if (on == motion) return
    motion = on
    updateSurface()
    updateAnalysis()
  }

  fun setFollow(on: Boolean) {
    if (on == follow) return
    follow = on
    if (!on && !manualZoom) { zoomTarget = 1f; mainHandler.post(zoomStep) }
    updateSurface()
    updateAnalysis()
  }

  fun setAudio(on: Boolean) { if (on != audio) { audio = on; if (url != null) start() } }
  fun setVolume(v: Double) { volume = v.toFloat().coerceIn(0f, 1f); player?.volume = if (audio) volume else 0f }
  fun setLoop(on: Boolean) { loop = on; player?.repeatMode = if (on) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF }
  fun setPaused(on: Boolean) { paused = on; player?.playWhenReady = !on }

  /** The detection and video numbers, in JSON (see analyse()). */
  fun setParams(json: String?) {
    params = try { if (json.isNullOrBlank()) JSONObject() else JSONObject(json) } catch (e: Exception) { JSONObject() }
    updateSurface()
    updateAnalysis()
  }

  /** Manual zoom: {"scale": 2, "x": 0.3, "y": 0.6} (centre in fractions of the video). */
  fun setZoom(json: String?) {
    val z = try { if (json.isNullOrBlank()) null else JSONObject(json) } catch (e: Exception) { null }
    manualZoom = z != null && z.optDouble("scale", 1.0) > 1.0
    zoomTarget = (z?.optDouble("scale", 1.0) ?: 1.0).toFloat().coerceIn(1f, 8f)
    cxTarget = (z?.optDouble("x", 0.5) ?: 0.5).toFloat().coerceIn(0f, 1f)
    cyTarget = (z?.optDouble("y", 0.5) ?: 0.5).toFloat().coerceIn(0f, 1f)
    updateSurface()
    mainHandler.removeCallbacks(zoomStep); mainHandler.post(zoomStep)
  }
  private var manualZoom = false

  fun setThreshold(v: Double) {
    threshold = v.toFloat().coerceIn(0.001f, 0.5f)
  }

  fun setFill(on: Boolean) {
    fill = on
    playerView.resizeMode = if (on) AspectRatioFrameLayout.RESIZE_MODE_ZOOM else AspectRatioFrameLayout.RESIZE_MODE_FIT
    transform()
  }

  /** TextureView when needed, PlayerView otherwise; the player moves from one to the other. */
  private fun updateSurface() {
    val needed = circle || motion || follow || manualZoom || isCamera() || params.optBoolean("texture", false)
    if (needed && texture == null) {
      removeView(playerView)
      val t = TextureView(context)
      addView(t, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
      t.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> transform() }
      texture = t
      if (url != null) start()
    } else if (!needed && texture != null) {
      texture?.let { removeView(it) }
      texture = null
      addView(playerView, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
      if (url != null) start()
    } else {
      transform()
    }
  }

  // --- Zoom: "cover" (circle or fill) or "fit", plus the digital zoom of "follow". ---
  private var zoom = 1f
  private var zoomTarget = 1f
  private var cx = 0.5f
  private var cy = 0.5f
  private var cxTarget = 0.5f
  private var cyTarget = 0.5f
  private val zoomStep = object : Runnable {
    override fun run() {
      val k = 0.12f
      zoom += (zoomTarget - zoom) * k
      cx += (cxTarget - cx) * k
      cy += (cyTarget - cy) * k
      transform()
      val still = Math.abs(zoomTarget - zoom) < 0.003f && Math.abs(cxTarget - cx) < 0.002f && Math.abs(cyTarget - cy) < 0.002f
      if (!still) mainHandler.postDelayed(this, 33)
    }
  }

  private fun transform() {
    val t = texture ?: return
    val w = t.width.toFloat()
    val h = t.height.toFloat()
    if (w <= 0f || h <= 0f || videoW <= 0 || videoH <= 0) return
    val base = if (circle || fill) maxOf(w / videoW, h / videoH) else minOf(w / videoW, h / videoH)
    val m = Matrix()
    // The TextureView stretches the video over the view: bring it back to the right proportions.
    m.setScale(videoW * base / w, videoH * base / h, w / 2f, h / 2f)
    if (zoom > 1.001f) {
      // Where the point (cx, cy) of the video is on screen now:
      val dw = videoW * base
      val dh = videoH * base
      val px = (w - dw) / 2f + cx * dw
      val py = (h - dh) / 2f + cy * dh
      m.postScale(zoom, zoom, px, py)
      m.postTranslate(w / 2f - px, h / 2f - py)
      // No black borders: the zoomed video must cover the view where it can.
      val r = RectF(0f, 0f, w, h)
      m.mapRect(r)
      var dx = 0f
      var dy = 0f
      if (r.width() >= w) { if (r.left > 0f) dx = -r.left else if (r.right < w) dx = w - r.right } else dx = (w - r.width()) / 2f - r.left
      if (r.height() >= h) { if (r.top > 0f) dy = -r.top else if (r.bottom < h) dy = h - r.bottom } else dy = (h - r.height()) / 2f - r.top
      m.postTranslate(dx, dy)
    }
    t.setTransform(m)
  }

  // --- Motion: an adaptive background, on the tablet. ---
  //  - the frame is compared with a BACKGROUND (slow average), not with the previous one:
  //    compression and infrared noise averages out;
  //  - every point has an "activity" that remembers how often it changes: the clock printed
  //    by the camera, a flag, a tree in the wind change all the time and are ignored;
  //  - only points with at least two changed neighbours count: isolated dots are noise;
  //  - if more than half the picture changes (the camera turns, a light goes on, infrared
  //    switching) it isn't motion: the background restarts from there.
  // Also: if the frame stays IDENTICAL for 12 s the stream is frozen (real cameras always
  // have a bit of noise) and it is restarted.
  private val LW = 64
  private val LH = 36
  private val N = LW * LH
  private var background: FloatArray? = null
  private var pointActivity = FloatArray(N)
  private var previous: IntArray? = null
  private var small: Bitmap? = null
  private var lastSent = 0f
  private var lastMotion = 0L
  private var identical = 0
  private val STEP get() = number("stepMs", 600.0).toLong().coerceIn(100, 10000)
  private val analyser = object : Runnable {
    override fun run() {
      if (!(motion || follow)) return
      try { analyse() } catch (e: Throwable) {}
      mainHandler.postDelayed(this, STEP)
    }
  }

  private fun updateAnalysis() {
    mainHandler.removeCallbacks(analyser)
    if ((motion || follow) && isAttachedToWindow) mainHandler.postDelayed(analyser, STEP)
    if (!(motion || follow)) resetBackground()
  }

  private fun resetBackground() {
    background = null
    previous = null
    pointActivity = FloatArray(N)
    identical = 0
  }

  private fun analyse() {
    val t = texture ?: return
    if (!t.isAvailable || !(camera != null || player?.playbackState == Player.STATE_READY)) return
    val b = small ?: Bitmap.createBitmap(LW, LH, Bitmap.Config.ARGB_8888).also { small = it }
    t.getBitmap(b)
    val px = IntArray(N)
    b.getPixels(px, 0, LW, 0, 0, LW, LH)
    val grey = IntArray(N)
    for (i in 0 until N) {
      val c = px[i]
      grey[i] = (((c shr 16) and 0xff) * 3 + ((c shr 8) and 0xff) * 6 + (c and 0xff)) / 10
    }
    // Frozen?
    val before = previous
    previous = grey
    if (before != null) {
      var same = true
      for (i in 0 until N) if (grey[i] != before[i]) { same = false; break }
      identical = if (same) identical + 1 else 0
      if (identical * STEP > number("frozenMs", 12000.0) && !isCamera() && !paused && player?.isPlaying == true) {
        identical = 0
        send("frozen", "no new frame for 12 s: restarting")
        mainHandler.post { start() }
        return
      }
    }
    val bg = background
    if (bg == null) {
      background = FloatArray(N) { grey[it].toFloat() }
      return
    }
    var mean = 0f
    for (i in 0 until N) mean += grey[i] - bg[i]
    val shift = mean / N
    val changed = BooleanArray(N)
    var rawCount = 0
    val pixelDiff = number("pixelDiff", 24.0).toFloat()
    val edgeDiff = number("edgeDiff", 14.0).toFloat()
    val grow = number("grow", 2.0).toInt().coerceIn(0, 8)
    val maxActivity = number("maxActivity", 0.2).toFloat()
    val minNeighbours = number("neighbors", 2.0).toInt()
    val sceneShare = number("sceneChange", 0.5)
    val slowRate = number("backgroundSlow", 0.02).toFloat()
    val fastRate = number("backgroundFast", 0.1).toFloat()
    val useEdges = params.optBoolean("edges", true)
    if (params.optBoolean("grid", false)) {
      // The raw 64x36 greys to the mini app: it can run its own analysis in JS.
      val g = ByteArray(N) { grey[it].toByte() }
      onMotion(mapOf("level" to -1.0, "grid" to android.util.Base64.encodeToString(g, android.util.Base64.NO_WRAP), "gridWidth" to LW, "gridHeight" to LH))
    }
    for (i in 0 until N) {
      if (Math.abs(grey[i] - bg[i] - shift) > pixelDiff) { changed[i] = true; rawCount++ }
    }
    // A light switching on (a headlight, a lamp) changes the brightness but not the SHAPES:
    // a point counts only if the edges around it change too (gradient).
    val edges = BooleanArray(N)
    for (y in 0 until LH - 1) for (x in 0 until LW - 1) {
      val i = y * LW + x
      if (!changed[i]) continue
      val gNow = Math.abs(grey[i + 1] - grey[i]) + Math.abs(grey[i + LW] - grey[i])
      val gBg = Math.abs(bg[i + 1] - bg[i]) + Math.abs(bg[i + LW] - bg[i])
      // Edges that appeared or disappeared, net of the scaling due to light.
      val ratio = (grey[i] + 1f) / (bg[i] + 1f)
      if (!useEdges || Math.abs(gNow - gBg * ratio) > edgeDiff) edges[i] = true
    }
    // The "new edges" zone grows by 2 points: the uniform inside of a figure (a dark
    // jacket) counts together with its edges.
    val zone = BooleanArray(N)
    for (y in 0 until LH) for (x in 0 until LW) {
      if (!edges[y * LW + x]) continue
      for (yy in maxOf(0, y - grow)..minOf(LH - 1, y + grow)) for (xx in maxOf(0, x - grow)..minOf(LW - 1, x + grow)) zone[yy * LW + xx] = true
    }
    // The whole scene changed (the camera turns, the light, infrared): start over.
    if (rawCount > N * sceneShare) {
      for (i in 0 until N) bg[i] = grey[i].toFloat()
      if (lastSent >= threshold) onMotion(mapOf("level" to 0.0, "scene" to true))
      lastSent = 0f
      return
    }
    var counted = 0
    var x0 = LW; var y0 = LH; var x1 = -1; var y1 = -1
    for (y in 0 until LH) for (x in 0 until LW) {
      val i = y * LW + x
      val c = changed[i] && zone[i]
      // Activity: how often this point changes (slow average, about 30 s).
      pointActivity[i] = pointActivity[i] * 0.98f + (if (c) 0.02f else 0f)
      if (!c || pointActivity[i] > maxActivity) continue
      var neighbours = 0
      if (x > 0 && changed[i - 1] && zone[i - 1]) neighbours++
      if (x < LW - 1 && changed[i + 1] && zone[i + 1]) neighbours++
      if (y > 0 && changed[i - LW] && zone[i - LW]) neighbours++
      if (y < LH - 1 && changed[i + LW] && zone[i + LW]) neighbours++
      if (neighbours < minNeighbours) continue
      counted++
      if (x < x0) x0 = x; if (x > x1) x1 = x
      if (y < y0) y0 = y; if (y > y1) y1 = y
    }
    // The background slowly follows the scene (where there is motion even more slowly, so
    // someone who stops for a moment doesn't immediately become "background").
    for (i in 0 until N) {
      val k = if (changed[i]) slowRate else fastRate
      bg[i] += (grey[i] - bg[i]) * k
    }
    val level = counted.toFloat() / N
    val real = level >= threshold
    if (real || lastSent >= threshold || params.optBoolean("always", false)) {
      val m = mutableMapOf<String, Any>("level" to level.toDouble())
      if (real) {
        m["x"] = x0.toDouble() / LW; m["y"] = y0.toDouble() / LH
        m["w"] = (x1 - x0 + 1).toDouble() / LW; m["h"] = (y1 - y0 + 1).toDouble() / LH
      }
      onMotion(m)
    }
    lastSent = if (real) level else 0f
    if (follow && !manualZoom) {
      val now = System.currentTimeMillis()
      if (real) {
        lastMotion = now
        val bw = (x1 - x0 + 1).toFloat() / LW
        val bh = (y1 - y0 + 1).toFloat() / LH
        cxTarget = (x0 + (x1 - x0 + 1) / 2f) / LW
        cyTarget = (y0 + (y1 - y0 + 1) / 2f) / LH
        zoomTarget = (0.7f / maxOf(bw, bh)).coerceIn(1f, number("maxZoom", 2.2).toFloat())
        mainHandler.removeCallbacks(zoomStep); mainHandler.post(zoomStep)
      } else if (now - lastMotion > number("returnMs", 5000.0) && zoomTarget != 1f) {
        zoomTarget = 1f; cxTarget = 0.5f; cyTarget = 0.5f
        mainHandler.removeCallbacks(zoomStep); mainHandler.post(zoomStep)
      }
    }
  }

  /** A small picture (JPEG 320x180, base64) of what is shown now: for reports. */
  private var snapshotRequest = 0.0
  fun setSnapshot(n: Double) {
    if (n == snapshotRequest) return
    snapshotRequest = n
    if (n <= 0.0) return
    mainHandler.post {
      try {
        val t = texture ?: return@post
        if (!t.isAvailable) return@post
        val fw = number("snapshotWidth", 320.0).toInt().coerceIn(16, 1920)
        val fh = number("snapshotHeight", 180.0).toInt().coerceIn(16, 1080)
        val photo = t.getBitmap(fw, fh) ?: return@post
        val out = java.io.ByteArrayOutputStream()
        photo.compress(Bitmap.CompressFormat.JPEG, number("snapshotQuality", 55.0).toInt().coerceIn(10, 95), out)
        photo.recycle()
        onSnapshot(mapOf("n" to n, "jpeg" to android.util.Base64.encodeToString(out.toByteArray(), android.util.Base64.NO_WRAP)))
      } catch (e: Throwable) {}
    }
  }

  private fun send(status: String, detail: String = "") {
    onStatus(mapOf("status" to status, "detail" to detail))
  }

  private fun stop() {
    mainHandler.removeCallbacks(retry)
    camera?.let { c -> try { c.stopPreview() } catch (_: Exception) {}; try { c.release() } catch (_: Exception) {} }
    camera = null
    // First stop and detach the surface, then release: on Android 5 a decoder released while
    // still drawing can crash the system media service.
    player?.let { p ->
      try { p.playWhenReady = false } catch (_: Throwable) {}
      try { p.stop() } catch (_: Throwable) {}
      try { p.clearVideoSurface() } catch (_: Throwable) {}
      try { p.release() } catch (_: Throwable) {}
    }
    player = null
    playerView.player = null
    resetBackground()
  }

  private fun start() {
    try { startInner() } catch (e: Throwable) {
      // A source Media3 can't open must not crash the app.
      try { player?.release() } catch (_: Throwable) {}
      player = null
      send("error", "${e.javaClass.simpleName}: ${e.message ?: ""}".take(240))
    }
  }

  private fun startInner() {
    stop()
    val u = url ?: return
    if (u.isBlank()) return
    if (isCamera()) { startCamera(); return }
    val rtsp = u.startsWith("rtsp", true)
    val loadControl = if (rtsp || params.optBoolean("lowLatency", false)) DefaultLoadControl.Builder()
      .setBufferDurationsMs(500, 4000, 250, 500)
      .build() else DefaultLoadControl()
    // On a slow tablet closing a dead stream can take seconds.
    // Software decoder fallback: on cheap tablets hardware decoders are few (2-3) and with
    // several cameras at once they run out (DECODER_INIT_FAILED 0x80001001). With the
    // fallback the stream starts anyway, with Android's software decoder, instead of failing.
    val renderers = DefaultRenderersFactory(context).setEnableDecoderFallback(true)
    val p = ExoPlayer.Builder(context, renderers).setLoadControl(loadControl).setReleaseTimeoutMs(4000).build()
    player = p
    p.trackSelectionParameters = p.trackSelectionParameters.buildUpon()
      .setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, !audio)
      .build()
    p.volume = if (audio) volume else 0f
    p.repeatMode = if (loop) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
    val item = MediaItem.fromUri(if (u.startsWith("/")) Uri.fromFile(java.io.File(u)) else Uri.parse(u))
    val source = if (rtsp) RtspMediaSource.Factory()
      .setSocketFactory(AcceptHeaderSocketFactory())
      .setForceUseRtpTcp(!params.optBoolean("udp", false))
      .setTimeoutMs(number("timeoutMs", 8000.0).toLong())
      .createMediaSource(item)
    else {
      // HTTP with React Native's client: on old tablets it has the modern roots (Certificates.kt).
      // With timeouts: a stalled stream must give an error (and retry), not stay silent.
      val wait = number("timeoutMs", 15000.0).toLong()
      val http = OkHttpDataSource.Factory(OkHttpClientProvider.getOkHttpClient().newBuilder()
        .connectTimeout(wait, java.util.concurrent.TimeUnit.MILLISECONDS)
        .readTimeout(wait, java.util.concurrent.TimeUnit.MILLISECONDS).build())
      DefaultMediaSourceFactory(DefaultDataSource.Factory(context, http)).createMediaSource(item)
    }
    p.setMediaSource(source)
    p.addListener(object : Player.Listener {
      override fun onPlaybackStateChanged(state: Int) {
        when (state) {
          Player.STATE_BUFFERING -> send("loading")
          Player.STATE_READY -> send("live")
          // A camera that "ends" has dropped: retry. A video really ends.
          Player.STATE_ENDED -> { send("ended"); if (rtsp) mainHandler.postDelayed(retry, 3000) }
          else -> {}
        }
      }
      override fun onVideoSizeChanged(size: VideoSize) {
        videoW = size.width
        videoH = size.height
        transform()
        send("size", "${size.width}x${size.height}")
      }
      override fun onPlayerError(error: PlaybackException) {
        // The real cause is at the bottom of the chain (for example "need to implement
        // processAggregationPacket" for some H265): that's the one needed to understand.
        var cause: Throwable = error
        while (cause.cause != null && cause.cause !== cause) cause = cause.cause!!
        send("error", "${error.errorCodeName}: ${cause.javaClass.simpleName}: ${cause.message ?: ""}".take(240))
        mainHandler.removeCallbacks(retry)
        if (params.optBoolean("retry", true)) mainHandler.postDelayed(retry, number("retryMs", 5000.0).toLong())
      }
    })
    val t = texture
    if (t != null) p.setVideoTextureView(t) else playerView.player = p
    p.playWhenReady = !paused
    p.prepare()
  }

  /** The video position (ms) and the duration, for mini apps that act as a player. */
  fun position(): Map<String, Any> {
    val p = player ?: return emptyMap()
    return mapOf("ms" to p.currentPosition.toDouble(), "duration" to p.duration.toDouble())
  }

  fun seekTo(ms: Double) { player?.seekTo(ms.toLong()) }

  // --- The tablet's camera (classic Camera API: works from Android 5 to today). ---
  // Note: on Android 5 every Camera.open leaks two AudioFlinger sessions until the app
  // restarts (an Android system bug): mini apps should not reopen the camera in a loop.
  private fun isCamera() = url?.startsWith("camera:", true) == true

  @Suppress("DEPRECATION")
  private fun startCamera() {
    val t = texture ?: return
    val st = t.surfaceTexture
    if (st == null || !t.isAvailable) {
      t.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
        override fun onSurfaceTextureAvailable(s: android.graphics.SurfaceTexture, w: Int, h: Int) { startCamera() }
        override fun onSurfaceTextureSizeChanged(s: android.graphics.SurfaceTexture, w: Int, h: Int) { transform() }
        override fun onSurfaceTextureDestroyed(s: android.graphics.SurfaceTexture): Boolean { stop(); return true }
        override fun onSurfaceTextureUpdated(s: android.graphics.SurfaceTexture) {}
      }
      return
    }
    send("loading")
    try {
      val front = url!!.contains("front", true)
      val info = android.hardware.Camera.CameraInfo()
      var id = -1
      for (i in 0 until android.hardware.Camera.getNumberOfCameras()) {
        android.hardware.Camera.getCameraInfo(i, info)
        if ((info.facing == android.hardware.Camera.CameraInfo.CAMERA_FACING_FRONT) == front) { id = i; break }
      }
      if (id < 0) id = 0
      android.hardware.Camera.getCameraInfo(id, info)
      val c = android.hardware.Camera.open(id)
      // Right here: if a later step fails, stop() releases it (otherwise it stays taken).
      camera = c
      val pr = c.parameters
      val wantW = number("width", 1280.0).toInt()
      val wantH = number("height", 720.0).toInt()
      val size = pr.supportedPreviewSizes.minByOrNull { Math.abs(it.width - wantW) + Math.abs(it.height - wantH) }
      if (size != null) pr.setPreviewSize(size.width, size.height)
      if (pr.supportedFocusModes?.contains(android.hardware.Camera.Parameters.FOCUS_MODE_CONTINUOUS_VIDEO) == true) {
        pr.focusMode = android.hardware.Camera.Parameters.FOCUS_MODE_CONTINUOUS_VIDEO
      }
      try { c.parameters = pr } catch (_: Exception) {}
      val wm = context.getSystemService(Context.WINDOW_SERVICE) as android.view.WindowManager
      val degrees = when (wm.defaultDisplay.rotation) { 1 -> 90; 2 -> 180; 3 -> 270; else -> 0 }
      val rotation = if (info.facing == android.hardware.Camera.CameraInfo.CAMERA_FACING_FRONT) (360 - (info.orientation + degrees) % 360) % 360
        else (info.orientation - degrees + 360) % 360
      c.setDisplayOrientation(rotation)
      c.setPreviewTexture(st)
      c.startPreview()
      camera = c
      val sz = c.parameters.previewSize
      if (rotation % 180 == 0) { videoW = sz.width; videoH = sz.height } else { videoW = sz.height; videoH = sz.width }
      transform()
      send("size", "${videoW}x${videoH}")
      send("live")
      updateAnalysis()
    } catch (e: Throwable) {
      camera?.let { try { it.release() } catch (_: Throwable) {} }
      camera = null
      send("error", "camera: ${e.javaClass.simpleName}: ${e.message ?: ""} (CAMERA permission?)")
      mainHandler.removeCallbacks(retry)
      mainHandler.postDelayed(retry, 10000)
    }
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    name?.let { if (live[it] === this) live.remove(it) }
    mainHandler.removeCallbacks(analyser)
    mainHandler.removeCallbacks(zoomStep)
    stop()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    name?.let { live[it] = this }
    if (player == null && url != null) start()
    updateAnalysis()
  }
}
