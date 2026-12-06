package com.aster.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

class PikoSoundSynthesisTest {

    @Test
    fun `fallback cues render steady non-clipping PCM waveforms`() {
        assertEquals(340 * PikoSynthesis.SAMPLE_RATE / 1000, PikoSynthesis.render(PikoSynthesis.SoundCue.REPLY_DONE).size)
        assertEquals(540 * PikoSynthesis.SAMPLE_RATE / 1000, PikoSynthesis.render(PikoSynthesis.SoundCue.ATTENTION).size)
        assertEquals(340 * PikoSynthesis.SAMPLE_RATE / 1000, PikoSynthesis.render(PikoSynthesis.SoundCue.ERROR).size)

        for (cue in PikoSynthesis.SoundCue.values()) {
            val pcm = PikoSynthesis.render(cue)
            val peak = pcm.maxOf { abs(it.toInt()) }
            assertTrue("$cue peak $peak outside 0.60–0.82 band", peak in (Short.MAX_VALUE * 0.60).toInt()..(Short.MAX_VALUE * 0.82).toInt())
            assertTrue(pcm.none { it == Short.MAX_VALUE || it == Short.MIN_VALUE })
        }
    }
}
