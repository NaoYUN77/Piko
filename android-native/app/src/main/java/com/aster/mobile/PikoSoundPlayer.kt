package com.aster.mobile

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import java.util.concurrent.Executors
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * Pure-JVM acoustic chime synthesizer for in-app cue sounds.
 *
 * Uses natural exponential decay (higher overtones roll off faster than the fundamental,
 * like a struck crystal/marimba bar) with a click-free 5ms raised-cosine onset and
 * overlapping harmonic resonance between notes — avoiding flat trapezoidal "microwave beep"
 * plateaus.
 */
object PikoSynthesis {

    const val SAMPLE_RATE = 44_100

    /** Peak amplitude (fraction of full scale) — crisp & audible without clipping. */
    const val PEAK = 0.72

    enum class SoundCue { REPLY_DONE, ATTENTION, ERROR }

    /** One acoustic strike placed on an overlapping timeline (ms). */
    private data class Strike(
        val freqHz: Double,
        val startMs: Int,
        val durationMs: Int,
        val gain: Double,
        val decayRate: Double,
        val overtoneMix: Double = 0.22,
    )

    private val REPLY_DONE_STRIKES = listOf(
        // Silky rising perfect-fifth crystal chime: F5 -> C6 (~440ms total)
        Strike(freqHz = 698.46, startMs = 0, durationMs = 260, gain = 0.72, decayRate = 11.0),
        Strike(freqHz = 1046.50, startMs = 95, durationMs = 345, gain = 1.00, decayRate = 8.2),
    )

    private val ATTENTION_STRIKES = listOf(
        // Clear, pleasant rising major triad: F5 -> A5 -> C6 (~580ms total)
        Strike(freqHz = 698.46, startMs = 0, durationMs = 220, gain = 0.70, decayRate = 11.5),
        Strike(freqHz = 880.00, startMs = 105, durationMs = 240, gain = 0.82, decayRate = 10.5),
        Strike(freqHz = 1046.50, startMs = 215, durationMs = 365, gain = 1.00, decayRate = 7.8),
    )

    private val ERROR_STRIKES = listOf(
        // Soft muted woody double-tap: D4 -> A3 (~360ms total)
        Strike(freqHz = 293.66, startMs = 0, durationMs = 180, gain = 0.85, decayRate = 16.0, overtoneMix = 0.14),
        Strike(freqHz = 220.00, startMs = 120, durationMs = 240, gain = 0.90, decayRate = 14.0, overtoneMix = 0.14),
    )

    private fun strikesFor(cue: SoundCue): List<Strike> = when (cue) {
        SoundCue.REPLY_DONE -> REPLY_DONE_STRIKES
        SoundCue.ATTENTION -> ATTENTION_STRIKES
        SoundCue.ERROR -> ERROR_STRIKES
    }

    /** Total rendered length in samples for a cue. */
    fun sampleCount(cue: SoundCue): Int {
        val totalMs = strikesFor(cue).maxOf { it.startMs + it.durationMs }
        return totalMs * SAMPLE_RATE / 1000
    }

    /**
     * Render a cue to 16-bit mono PCM at [SAMPLE_RATE], normalized cleanly to [PEAK].
     */
    fun render(cue: SoundCue): ShortArray {
        val totalSamples = sampleCount(cue)
        val mix = DoubleArray(totalSamples)
        val attackSamples = SAMPLE_RATE * 5 / 1000 // 5ms raised-cosine onset
        val tailSamples = SAMPLE_RATE * 25 / 1000  // 25ms smooth tail fade-out

        for (strike in strikesFor(cue)) {
            val start = strike.startMs * SAMPLE_RATE / 1000
            val count = strike.durationMs * SAMPLE_RATE / 1000
            val omega = 2.0 * PI * strike.freqHz / SAMPLE_RATE
            val limit = minOf(count, totalSamples - start)
            for (i in 0 until limit) {
                val tSec = i.toDouble() / SAMPLE_RATE
                val attackEnv = if (i < attackSamples) {
                    0.5 * (1.0 - cos(PI * i / attackSamples))
                } else {
                    1.0
                }
                val tailEnv = if (i > count - tailSamples) {
                    (count - i).toDouble().coerceAtLeast(0.0) / tailSamples
                } else {
                    1.0
                }
                val h1 = sin(omega * i) * exp(-tSec * strike.decayRate)
                val h2 = strike.overtoneMix * sin(2.0 * omega * i) * exp(-tSec * strike.decayRate * 2.4)
                val h3 = (strike.overtoneMix * 0.27) * sin(3.0 * omega * i) * exp(-tSec * strike.decayRate * 4.2)
                mix[start + i] += (h1 + h2 + h3) * attackEnv * tailEnv * strike.gain
            }
        }

        var maxAbs = 0.0
        for (sample in mix) {
            val a = abs(sample)
            if (a > maxAbs) maxAbs = a
        }
        val out = ShortArray(totalSamples)
        if (maxAbs <= 1e-9) return out
        val scale = Short.MAX_VALUE * PEAK / maxAbs
        for (i in 0 until totalSamples) {
            val scaled = (mix[i] * scale).roundToInt()
                .coerceIn(Short.MIN_VALUE + 1, Short.MAX_VALUE - 1)
            out[i] = scaled.toShort()
        }
        return out
    }
}

/**
 * Foreground cue player + haptics: synthesized [AudioTrack] crystal chimes plus
 * crisp haptics. Respects system Silent/Vibrate mode for live cues while keeping
 * Settings 「试听」 always audible via the media stream.
 */
class PikoSoundPlayer(context: Context) {

    private val app = context.applicationContext
    private val prefs = app.getSharedPreferences(AsterKeepAliveService.PREFS_NAME, Context.MODE_PRIVATE)
    private val executor = Executors.newSingleThreadExecutor()

    var soundEnabled: Boolean
        get() = prefs.getBoolean(PREF_SOUND_ENABLED, true)
        set(value) {
            prefs.edit()
                .putBoolean(PREF_SOUND_ENABLED, value)
                .putBoolean(AsterKeepAliveService.PREF_MUTED, !value)
                .apply()
        }

    var hapticsEnabled: Boolean
        get() = prefs.getBoolean(PREF_HAPTICS_ENABLED, true)
        set(value) {
            prefs.edit().putBoolean(PREF_HAPTICS_ENABLED, value).apply()
        }

    /** Live SSE cue — honors the user's sound/haptic toggles and phone ringer mode. */
    fun play(cue: PikoSynthesis.SoundCue) = playInternal(cue, preview = false)

    /** Settings 「试听」: always audible on the media stream so the user can judge the tone. */
    fun preview(cue: PikoSynthesis.SoundCue) = playInternal(cue, preview = true)

    private fun playInternal(cue: PikoSynthesis.SoundCue, preview: Boolean) {
        if (soundEnabled || preview) {
            executor.execute {
                runCatching { playPcm(PikoSynthesis.render(cue), preview) }
                    .onFailure { Log.w(TAG, "Cue playback failed", it) }
            }
        }
        if (hapticsEnabled) vibrate(cue)
    }

    private fun playPcm(samples: ShortArray, preview: Boolean) {
        val am = app.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        if (!preview && am != null && am.ringerMode != AudioManager.RINGER_MODE_NORMAL) {
            // Respect system Vibrate / Silent mode for live in-app cues.
            return
        }
        // Preview always uses USAGE_MEDIA; live cues prefer USAGE_NOTIFICATION unless
        // STREAM_NOTIFICATION is zeroed on OEM ROMs while media volume is audible.
        val useMediaStream = preview || (
            am != null &&
                am.getStreamVolume(AudioManager.STREAM_NOTIFICATION) == 0 &&
                am.getStreamVolume(AudioManager.STREAM_MUSIC) > 0
            )
        val usage = if (useMediaStream) {
            AudioAttributes.USAGE_MEDIA
        } else {
            AudioAttributes.USAGE_NOTIFICATION
        }
        val contentType = if (useMediaStream) {
            AudioAttributes.CONTENT_TYPE_MUSIC
        } else {
            AudioAttributes.CONTENT_TYPE_SONIFICATION
        }

        val byteCount = samples.size * 2
        val track = AudioTrack.Builder()
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(usage)
                    .setContentType(contentType)
                    .build(),
            )
            .setAudioFormat(
                AudioFormat.Builder()
                    .setSampleRate(PikoSynthesis.SAMPLE_RATE)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .build(),
            )
            .setBufferSizeInBytes(byteCount)
            .setTransferMode(AudioTrack.MODE_STATIC)
            .build()
        try {
            if (track.state != AudioTrack.STATE_INITIALIZED) {
                Log.w(TAG, "AudioTrack failed to initialize (state=${track.state})")
                return
            }
            val written = track.write(samples, 0, samples.size)
            if (written <= 0) return
            track.play()
            Thread.sleep(samples.size * 1000L / PikoSynthesis.SAMPLE_RATE + 70)
        } finally {
            runCatching { track.stop() }
            runCatching { track.release() }
        }
    }

    private fun vibrator(): Vibrator? {
        val v = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            (app.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            app.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
        return v?.takeIf { it.hasVibrator() }
    }

    private fun vibrate(cue: PikoSynthesis.SoundCue) {
        val v = vibrator() ?: return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val effect = when (cue) {
                    PikoSynthesis.SoundCue.REPLY_DONE ->
                        VibrationEffect.createOneShot(20, VibrationEffect.DEFAULT_AMPLITUDE)
                    PikoSynthesis.SoundCue.ATTENTION ->
                        VibrationEffect.createWaveform(longArrayOf(0, 140, 90, 180), -1)
                    PikoSynthesis.SoundCue.ERROR ->
                        VibrationEffect.createOneShot(110, VibrationEffect.DEFAULT_AMPLITUDE)
                }
                v.vibrate(effect)
            } else {
                @Suppress("DEPRECATION")
                when (cue) {
                    PikoSynthesis.SoundCue.REPLY_DONE -> v.vibrate(20)
                    PikoSynthesis.SoundCue.ATTENTION -> v.vibrate(longArrayOf(0, 140, 90, 180), -1)
                    PikoSynthesis.SoundCue.ERROR -> v.vibrate(110)
                }
            }
        } catch (ignored: Exception) {}
    }

    fun close() {
        executor.shutdown()
    }

    companion object {
        private const val TAG = "PikoSoundPlayer"
        const val PREF_SOUND_ENABLED = "soundEnabled"
        const val PREF_HAPTICS_ENABLED = "hapticsEnabled"
    }
}
