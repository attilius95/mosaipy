package expo.modules.kiosk

import android.content.Context
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import java.util.Locale

/** Alarm sounds with Android's tone generator: no files, works on Android 5 too. */
object Sound {
  private var generator: ToneGenerator? = null
  private val handler = Handler(Looper.getMainLooper())

  fun tone(context: Context, type: String, ms: Int): Boolean {
    return try {
      val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
      val max = audio.getStreamMaxVolume(AudioManager.STREAM_ALARM)
      val min = (max * 0.8).toInt()
      if (audio.getStreamVolume(AudioManager.STREAM_ALARM) < min) {
        try { audio.setStreamVolume(AudioManager.STREAM_ALARM, min, 0) } catch (e: Exception) {}
      }
      generator?.release()
      val g = ToneGenerator(AudioManager.STREAM_ALARM, 100)
      generator = g
      val tone = when (type) {
        "alarm" -> ToneGenerator.TONE_CDMA_EMERGENCY_RINGBACK
        "alert" -> ToneGenerator.TONE_PROP_BEEP2
        else -> ToneGenerator.TONE_PROP_BEEP
      }
      val duration = ms.coerceIn(100, 30000)
      g.startTone(tone, duration)
      handler.postDelayed({ if (generator === g) { g.release(); generator = null } }, duration + 200L)
      true
    } catch (e: Exception) {
      false
    }
  }

  // --- Speech: Android's text-to-speech (the one installed on the tablet), on the alarm stream.
  private var tts: TextToSpeech? = null
  private var ttsReady = false
  private var pending: Pair<String, String>? = null

  fun speak(context: Context, text: String, language: String): Boolean {
    return try {
      raiseVolume(context)
      val v = tts
      if (v == null) {
        pending = Pair(text, language)
        tts = TextToSpeech(context.applicationContext) { status ->
          ttsReady = status == TextToSpeech.SUCCESS
          pending?.let { (t, l) -> if (ttsReady) say(t, l) }
          pending = null
        }
      } else if (ttsReady) {
        say(text, language)
      } else {
        pending = Pair(text, language)
      }
      true
    } catch (e: Exception) {
      false
    }
  }

  private fun say(text: String, language: String) {
    val v = tts ?: return
    // forLanguageTag reads "it-IT" as language + country; Locale("it-IT") would take it all as a language.
    try { v.language = Locale.forLanguageTag(language) } catch (e: Exception) {}
    val p = Bundle()
    p.putInt(TextToSpeech.Engine.KEY_PARAM_STREAM, AudioManager.STREAM_ALARM)
    v.speak(text, TextToSpeech.QUEUE_FLUSH, p, "mosaipy")
  }

  private fun raiseVolume(context: Context) {
    val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    val min = (audio.getStreamMaxVolume(AudioManager.STREAM_ALARM) * 0.8).toInt()
    if (audio.getStreamVolume(AudioManager.STREAM_ALARM) < min) {
      try { audio.setStreamVolume(AudioManager.STREAM_ALARM, min, 0) } catch (e: Exception) {}
    }
  }
}
