package com.aster.mobile

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.media.Ringtone
import android.media.RingtoneManager
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import java.util.concurrent.Executors
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin

/**
 * Pure-JVM fallback PCM tone generator (steady-level tones with clean click-free edges,
 * no exponential decay). Used only when a device has no native system notification ringtone.
 */
object PikoSynthesis {

    const val SAMPLE_RATE = 44_100
    const val PEAK = 0.70

    enum class SoundCue { REPLY_DONE, ATTENTION, ERROR }

    private data class Note(val freqHz: Double, val holdMs: Int, val gapMs: Int)

    private val REPLY_DONE_NOTES = listOf(
        Note(659.25, 140, 40),
        Note(880.00, 160, 0),
    )

    private val ATTENTION_NOTES = listOf(
        Note(783.99, 140, 30),
        Note(987.77, 140, 30),
        Note(1174.66, 200, 0),
    )

    private val ERROR_NOTES = listOf(
        Note(330.00, 140, 40),
        Note(261.63, 160, 0),
    )

    private fun notesFor(cue: SoundCue): List<Note> = when (cue) {
        SoundCue.REPLY_DONE -> REPLY_DONE_NOTES
        SoundCue.ATTENTION -> ATTENTION_NOTES
        SoundCue.ERROR -> ERROR_NOTES
    }

    fun sampleCount(cue: SoundCue): Int =
        notesFor(cue).sumOf { it.holdMs + it.gapMs } * SAMPLE_RATE / 1000

    fun render(cue: SoundCue): ShortArray {
        val out = ShortArray(sampleCount(cue))
        var offset = 0
        for (note in notesFor(cue)) {
            val hold = note.holdMs * SAMPLE_RATE / 1000
            renderSteadyNote(note.freqHz, out, offset, hold)
            offset += hold + note.gapMs * SAMPLE_RATE / 1000
        }
        return out
    }

    private fun renderSteadyNote(freqHz: Double, out: ShortArray, offset: Int, count: Int) {
        val edge = min(count / 4, SAMPLE_RATE * 10 / 1000)
        val omega = 2.0 * PI * freqHz / SAMPLE_RATE
        val scale = Short.MAX_VALUE * PEAK
        for (i in 0 until count) {
            val env = when {
                i < edge -> i.toDouble() / edge
                i >= count - edge -> (count - i).toDouble() / edge
                else -> 1.0
            }
            val v = sin(omega * i) * env * scale
            out[offset + i] = v.toInt().coerceIn(Short.MIN_VALUE + 1, Short.MAX_VALUE - 1).toShort()
        }
    }
}

/**
 * Foreground cue player + haptics: plays the phone's normal native system notification
 * sound ([RingtoneManager.TYPE_NOTIFICATION]) with steady normal volume (no synthetic decay),
 * falling back to [AudioTrack] only if the device has no default notification ringtone.
 */
class PikoSoundPlayer(context: Context) {

    private val app = context.applicationContext
    private val prefs = app.getSharedPreferences(AsterKeepAliveService.PREFS_NAME, Context.MODE_PRIVATE)
    private val executor = Executors.newSingleThreadExecutor()

    @Volatile
    private var activeRingtone: Ringtone? = null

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

    /** Settings 「试听」: plays the phone's normal notification sound on the media stream. */
    fun preview(cue: PikoSynthesis.SoundCue) = playInternal(cue, preview = true)

    private fun playInternal(cue: PikoSynthesis.SoundCue, preview: Boolean) {
        if (soundEnabled || preview) {
            executor.execute {
                runCatching { playSystemOrFallback(cue, preview) }
                    .onFailure { Log.w(TAG, "Cue playback failed", it) }
            }
        }
        if (hapticsEnabled) vibrate(cue)
    }

    private fun playSystemOrFallback(cue: PikoSynthesis.SoundCue, preview: Boolean) {
        val am = app.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        if (!preview && am != null && am.ringerMode != AudioManager.RINGER_MODE_NORMAL) {
            return
        }
        val useMediaStream = preview || (
            am != null &&
                am.getStreamVolume(AudioManager.STREAM_NOTIFICATION) == 0 &&
                am.getStreamVolume(AudioManager.STREAM_MUSIC) > 0
            )
        val attrs = AudioAttributes.Builder()
            .setUsage(if (useMediaStream) AudioAttributes.USAGE_MEDIA else AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(if (useMediaStream) AudioAttributes.CONTENT_TYPE_MUSIC else AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()

        val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
            ?: RingtoneManager.getActualDefaultRingtoneUri(app, RingtoneManager.TYPE_NOTIFICATION)
        if (uri != null) {
            val ringtone = RingtoneManager.getRingtone(app, uri)
            if (ringtone != null) {
                runCatching { activeRingtone?.stop() }
                activeRingtone = ringtone
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    ringtone.audioAttributes = attrs
                }
                ringtone.play()
                return
            }
        }

        playFallbackPcm(PikoSynthesis.render(cue), attrs)
    }

    private fun playFallbackPcm(samples: ShortArray, attrs: AudioAttributes) {
        val track = AudioTrack.Builder()
            .setAudioAttributes(attrs)
            .setAudioFormat(
                AudioFormat.Builder()
                    .setSampleRate(PikoSynthesis.SAMPLE_RATE)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .build(),
            )
            .setBufferSizeInBytes(samples.size * 2)
            .setTransferMode(AudioTrack.MODE_STATIC)
            .build()
        try {
            if (track.state != AudioTrack.STATE_INITIALIZED) return
            val written = track.write(samples, 0, samples.size)
            if (written <= 0) return
            track.play()
            Thread.sleep(samples.size * 1000L / PikoSynthesis.SAMPLE_RATE + 60)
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
        runCatching { activeRingtone?.stop() }
        activeRingtone = null
        executor.shutdown()
    }

    companion object {
        private const val TAG = "PikoSoundPlayer"
        const val PREF_SOUND_ENABLED = "soundEnabled"
        const val PREF_HAPTICS_ENABLED = "hapticsEnabled"
    }
}
