package io.github.fenlor.vrfleet.agent.core

import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

class BackoffTest {
    @Test
    fun `doubles from 1 s to a 30 s cap with jitter, and resets`() {
        val b = Backoff(random = Random(42))
        val delays = List(8) { b.nextDelayMs() }
        val bases = listOf(1000L, 2000, 4000, 8000, 16000, 30000, 30000, 30000)
        delays.zip(bases).forEach { (d, base) ->
            assertTrue("$d not within 25% of $base", d in (base * 0.75).toLong()..(base * 1.25).toLong())
        }
        b.reset()
        assertTrue(b.nextDelayMs() <= 1250)
    }
}
