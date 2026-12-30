package com.getcallery.mobile

import com.getcallery.mobile.api.Recording
import com.getcallery.mobile.api.ShareLink
import com.getcallery.mobile.sync.LocalFile
import com.getcallery.mobile.sync.MOBILE_SOURCE
import java.time.Instant
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class RecordingAccessTest {
    private val file = LocalFile("content://synthetic/document/1", "sample.wav", 512L, 790L)
    private val receipt = file.entry("account", null, 1000L, "Backed up").copy(
        recordingId = "recording", externalId = "v1-original",
    )
    private val call = Recording("recording", file.name, file.size, "2026-04-01T00:00:00Z",
        source = MOBILE_SOURCE, externalId = receipt.externalId)

    @Test
    fun localPlaybackRejectsReplacedDocumentsAndStaleReceipts() = runBlocking {
        val noHash: suspend () -> String = { error("A modification time is available") }
        assertTrue(matchesLocalAudio(call, file, receipt, noHash))
        assertFalse(matchesLocalAudio(call, file.copy(modified = 791L), receipt, noHash))
        assertFalse(matchesLocalAudio(call, file, receipt.copy(recordingId = "other"), noHash))
        assertFalse(matchesLocalAudio(call.copy(externalId = "v1-another"), file, receipt, noHash))
    }

    @Test
    fun missingTimestampRequiresTheBackedUpContentIdentity() = runBlocking {
        val unknown = file.copy(modified = null)
        val original = receipt.copy(modified = null)
        assertTrue(matchesLocalAudio(call, unknown, original) { "v1-original" })
        assertFalse(matchesLocalAudio(call, unknown, original) { "v1-replaced" })
        val pending = unknown.entry("account", null, 1000L, "Queued")
        assertTrue(matchesLocalAudio(call.copy(id = "local:1", source = null, externalId = null), unknown, pending) {
            error("A local-only recording has no upload identity")
        })
    }

    @Test
    fun shareActionsExpireAtTheServerBoundaryAndHonorRevocation() {
        val expires = Instant.parse("2026-04-02T00:00:00Z")
        fun link(status: String, revoked: String? = null, expiry: String = expires.toString()) =
            ShareLink("link", "https://example.invalid/s/sample", "2026-04-01T00:00:00Z", expiry, revoked, status)
        val before = expires.minusSeconds(1)
        assertTrue(link("active").activeAt(before))
        assertFalse(link("active").activeAt(expires))
        assertFalse(link("revoked").activeAt(before))
        assertFalse(link("active", revoked = before.toString()).activeAt(before))
        assertFalse(link("active", expiry = "invalid").activeAt(before))
    }
}
