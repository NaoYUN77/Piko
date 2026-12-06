package com.aster.mobile

import com.aster.mobile.net.LiveStreamSnapshot
import com.aster.mobile.net.QueuedRequest
import com.aster.mobile.net.ServerEvent
import com.aster.mobile.net.UiMessage
import com.aster.mobile.state.Conversation
import com.aster.mobile.state.OutgoingMessage
import com.aster.mobile.state.OutgoingStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ConversationTest {

    private fun serverMsg(
        id: String,
        role: String = "user",
        text: String = "t",
        clientMessageId: String? = null,
        requestId: String? = null,
        createdAt: Long = 0,
    ) = UiMessage(
        id = id, role = role, text = text, createdAt = createdAt,
        status = "complete", clientMessageId = clientMessageId, requestId = requestId,
    )

    @Test
    fun `optimistic bubble is replaced once server echoes clientMessageId`() {
        val outgoing = OutgoingMessage("cm1", "hello", 10, status = OutgoingStatus.SENDING)
        var items = Conversation.mergeHistory(emptyList(), listOf(outgoing), emptyList())
        assertEquals(1, items.size)
        assertTrue(items[0].local)

        val durable = serverMsg("m1", clientMessageId = "cm1", requestId = "r1", createdAt = 11)
        items = Conversation.mergeHistory(listOf(durable), listOf(outgoing.copy(requestId = "r1")), emptyList())
        assertEquals(1, items.size)
        assertFalse(items[0].local)
    }

    @Test
    fun `queued outgoing hides from bubbles but stays out of duplicates`() {
        val outgoing = OutgoingMessage("cm1", "queued text", 10, status = OutgoingStatus.QUEUED, requestId = "r1")
        val items = Conversation.mergeHistory(emptyList(), listOf(outgoing), emptyList())
        assertTrue(items.isEmpty()) // queued lives in the queue panel only
    }

    @Test
    fun `assistant requestId never dedups a user optimistic row`() {
        val outgoing = OutgoingMessage("cm1", "hi", 10, status = OutgoingStatus.SENDING, requestId = "r1")
        val assistant = serverMsg("m2", role = "assistant", requestId = "r1", createdAt = 12)
        val items = Conversation.mergeHistory(listOf(assistant), listOf(outgoing), emptyList())
        assertEquals(2, items.size) // local bubble stays until a *user* row echoes it
    }

    @Test
    fun `remote steer row yields to durable history`() {
        val steer = Conversation.remoteSteerRow("steer:x", "c9", "remote steer", 20)
        var items = Conversation.mergeHistory(emptyList(), emptyList(), listOf(steer))
        assertEquals(1, items.size)
        assertTrue(items[0].steer)

        val durable = serverMsg("m9", requestId = "steer:x", createdAt = 21)
        items = Conversation.mergeHistory(listOf(durable), emptyList(), listOf(steer))
        assertEquals(1, items.size)
        assertTrue(items[0].steer)
        assertFalse(items[0].local)
    }

    @Test
    fun `queue changed reverts believed-steered outgoing to queued`() {
        val o = OutgoingMessage("cm1", "t", 10, status = OutgoingStatus.DONE, steer = true, requestId = "steer:cm1")
        val queue = listOf(QueuedRequest("r9", "cm1", "t", 10))
        val out = Conversation.reconcileWithQueue(listOf(o), queue)
        assertEquals(OutgoingStatus.QUEUED, out[0].status)
        assertFalse(out[0].steer)
        assertEquals("r9", out[0].requestId)
    }

    @Test
    fun `steer decision and fallback codes`() {
        assertTrue(Conversation.shouldSteer("r1", "running"))
        assertFalse(Conversation.shouldSteer("r1", "queued"))
        assertFalse(Conversation.shouldSteer(null, "running"))
        assertTrue(Conversation.steerFallbackCodes("NO_ACTIVE_REQUEST"))
        assertTrue(Conversation.steerFallbackCodes("REQUEST_NOT_ACTIVE"))
        assertFalse(Conversation.steerFallbackCodes("TEXT_TOO_LONG"))
    }

    @Test
    fun `markSubmitted and markSteerAccepted transitions`() {
        val o = OutgoingMessage("cm1", "t", 10)
        val submitted = Conversation.markSubmitted(o, "r1")
        assertEquals(OutgoingStatus.QUEUED, submitted.status)
        assertEquals("r1", submitted.requestId)

        val steered = Conversation.markSteerAccepted(o, "steer:cm1")
        assertEquals(OutgoingStatus.DONE, steered.status)
        assertTrue(steered.steer)
        assertEquals("steer:cm1", steered.requestId)
    }

    @Test
    fun `HTTP 202 arriving after SSE request running never downgrades to QUEUED`() {
        val sending = OutgoingMessage("cm1", "hello", 10, status = OutgoingStatus.SENDING)
        // Case A: SSE request.running already set activeRequestId=r1, activeStatus=running
        val afterLate202 = Conversation.markSubmitted(sending, "r1", activeRequestId = "r1", activeStatus = "running")
        assertEquals(OutgoingStatus.RUNNING, afterLate202.status)
        assertEquals("r1", afterLate202.requestId)

        // Case B: SSE request.running already promoted outgoing to RUNNING via clientMessageId
        val running = Conversation.markRunning(sending, "r1")
        assertEquals(OutgoingStatus.RUNNING, running.status)
        val stillRunning = Conversation.markSubmitted(running, "r1")
        assertEquals(OutgoingStatus.RUNNING, stillRunning.status)

        // Case C: SSE request.done already landed before HTTP 202
        val done = running.copy(status = OutgoingStatus.DONE)
        assertEquals(OutgoingStatus.DONE, Conversation.markSubmitted(done, "r1").status)
        assertEquals(OutgoingStatus.DONE, Conversation.markQueued(done, "r1").status)
    }

    @Test
    fun `queued outgoing stays visible in chat when not present in visible queue panel`() {
        val outgoing = OutgoingMessage("cm1", "missing race", 10, status = OutgoingStatus.QUEUED, requestId = "r1")
        // Present in visible queue panel -> hidden from chat bubbles
        val inPanel = Conversation.mergeHistory(
            emptyList(),
            listOf(outgoing),
            emptyList(),
            queued = listOf(QueuedRequest("r1", "cm1", "missing race", 10)),
        )
        assertTrue(inPanel.isEmpty())

        // Worker already claimed it (queue panel empty) -> MUST remain visible in chat!
        val claimedEmptyQueue = Conversation.mergeHistory(
            emptyList(),
            listOf(outgoing),
            emptyList(),
            queued = emptyList(),
        )
        assertEquals(1, claimedEmptyQueue.size)
        assertEquals("missing race", claimedEmptyQueue[0].text)
    }

    @Test
    fun `resolveSnapshotLive preserves in-flight thinking and clears stale live when idle`() {
        val activeRunning = ServerEvent.ActiveRequest(requestId = "r1", status = "running", clientMessageId = "c1")

        // Server still running + live thinking snapshot present -> keep exact live snapshot
        val withThinking = LiveStreamSnapshot(running = true, thinking = "analyzing X trends...")
        assertEquals(withThinking, Conversation.resolveSnapshotLive(activeRunning, withThinking))

        // Server still running but snapshot.live is null/idle -> synthesize running placeholder
        val placeholder = Conversation.resolveSnapshotLive(activeRunning, null)
        assertTrue(placeholder?.running == true)
        val fromIdleLive = Conversation.resolveSnapshotLive(activeRunning, LiveStreamSnapshot(running = false))
        assertTrue(fromIdleLive?.running == true)

        // Server finished in background (activeRequest == null, live == null/idle) -> clear live
        assertEquals(null, Conversation.resolveSnapshotLive(null, null))
        assertEquals(null, Conversation.resolveSnapshotLive(null, LiveStreamSnapshot(running = false)))
    }
}
