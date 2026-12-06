package com.aster.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

/**
 * Verifies the acoustic exponential-decay chime waveforms: clean duration, audible
 * loudness inside the headroom band, zero clipping, and smooth decay tail.
 */
class PikoSoundSynthesisTest {

    @Test
    fun `reply done renders a 440ms overlapping rising crystal chime`() {
        val pcm = PikoSynthesis.render(PikoSynthesis.SoundCue.REPLY_DONE)
        assertEquals(440 * PikoSynthesis.SAMPLE_RATE / 1000, pcm.size)
        // Tail decays smoothly toward silence (no abrupt cut-off click)
        val tailPeak = pcm.slice((pcm.size - 100) until pcm.size).maxOf { abs(it.toInt()) }
        assertTrue("Expected smooth tail fade-out, got $tailPeak", tailPeak < Short.MAX_VALUE / 20)
    }

    @Test
    fun `attention renders a 580ms rising major triad`() {
        val pcm = PikoSynthesis.render(PikoSynthesis.SoundCue.ATTENTION)
        assertEquals(580 * PikoSynthesis.SAMPLE_RATE / 1000, pcm.size)
    }

    @Test
    fun `error renders a 360ms soft low double tap`() {
        val pcm = PikoSynthesis.render(PikoSynthesis.SoundCue.ERROR)
        assertEquals(360 * PikoSynthesis.SAMPLE_RATE / 1000, pcm.size)
    }

    @Test
    fun `every cue is non-silent and peaks inside the loud band`() {
        for (cue in PikoSynthesis.SoundCue.values()) {
            val pcm = PikoSynthesis.render(cue)
            val peak = pcm.maxOf { abs(it.toInt()) }
            assertTrue("$cue must be audible", peak > Short.MAX_VALUE / 4)
            assertTrue(
                "$cue peak $peak outside 0.60–0.82 band",
                peak in (Short.MAX_VALUE * 0.60).toInt()..(Short.MAX_VALUE * 0.82).toInt(),
            )
        }
    }

    @Test
    fun `no sample ever clips at the rails`() {
        for (cue in PikoSynthesis.SoundCue.values()) {
            val pcm = PikoSynthesis.render(cue)
            assertTrue(pcm.none { it == Short.MAX_VALUE || it == Short.MIN_VALUE })
        }
    }
}
