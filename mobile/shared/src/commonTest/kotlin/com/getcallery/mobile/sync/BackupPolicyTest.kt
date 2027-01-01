package com.getcallery.mobile.sync

import com.getcallery.mobile.api.ApiException
import com.getcallery.mobile.api.Capabilities
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class BackupPolicyTest {
    private val file = LocalFile("doc-1", "synthetic.m4a", 1024, 15)
    private val row = file.entry("a", "tree", 0, "Checking")

    @Test
    fun scanRechecksOnlyUnsettledFiles() {
        val first = scanChanges("a", "tree", 0, listOf(file), emptyMap())
        assertEquals(listOf(row), first.changes)
        assertEquals(true, first.checkAgain)
        val previous = first.changes.associateBy { it.uri }
        val early = scanChanges("a", "tree", 500, listOf(file), previous)
        assertEquals(true, early.checkAgain)
        assertEquals(emptyList(), early.changes)
        val missing = scanChanges("a", "tree", STABILITY_DELAY_MS, emptyList(), previous)
        assertEquals(false, missing.checkAgain)
        assertEquals("Needs attention", missing.changes.single().state)
    }

    @Test
    fun unchangedHistoricalAndCancelledFilesStayExcluded() {
        for (state in listOf("Baseline", "Cancelled", "Backed up", "Needs attention")) {
            val existing = row.copy(state = state)
            assertNull(file.discover("a", "tree", STABILITY_DELAY_MS, existing))
            assertNull(file.copy(size = -1, modified = null).discover("a", "tree", STABILITY_DELAY_MS, existing))
            assertNull(file.copy(modified = null).discover("a", "tree", STABILITY_DELAY_MS, existing))
        }
    }

    @Test
    fun replacementsAtTheSameUriGetFreshStabilityChecksAndTransferIdentity() {
        for (state in listOf("Baseline", "Cancelled", "Backed up", "Needs attention")) {
            val existing = row.copy(state = state, externalId = "original", sessionId = "session", requestKey = "key")
            for (replacement in listOf(file.copy(size = 2048), file.copy(modified = 20))) {
                val first = scanChanges("a", "tree", 60_000, listOf(replacement), mapOf(file.uri to existing))
                val checking = first.changes.single()
                assertEquals(replacement.entry("a", "tree", 60_000, "Checking"), checking)
                assertEquals(true, first.checkAgain)
                assertNull(replacement.discover("a", "tree", 60_001, checking))
                assertEquals("Queued", replacement.discover("a", "tree", 60_000 + STABILITY_DELAY_MS, checking)?.state)
            }
        }
    }

    @Test
    fun emptyPlaceholdersResumeOnlyWhenReadableAndStable() {
        for (size in listOf(-1L, 0L)) {
            val placeholder = file.copy(size = size)
            val checking = placeholder.entry("a", "tree", 0, "Checking")
            val blocked = requireNotNull(placeholder.discover("a", "tree", STABILITY_DELAY_MS, checking))
            assertNull(placeholder.discover("a", "tree", 60_000, blocked))
            val resumed = requireNotNull(file.discover("a", "tree", 60_000, blocked))
            assertEquals("Checking", resumed.state)
            assertNull(file.discover("a", "tree", 60_001, resumed))
            assertEquals("Queued", file.discover("a", "tree", 60_000 + STABILITY_DELAY_MS, resumed)?.state)
            assertNull(file.discover("a", "tree", 60_000, checking.copy(state = "Baseline")))
            assertNull(file.discover("a", "tree", 60_000, checking.copy(state = "Cancelled")))
        }
    }

    @Test
    fun filesMustStopGrowingBeforeUpload() {
        assertEquals(row, file.discover("a", "tree", 0, null))
        assertNull(file.discover("a", "tree", 1, row))
        val changed = file.copy(size = 2048)
        val latest = requireNotNull(changed.discover("a", "tree", STABILITY_DELAY_MS, row))
        assertEquals("Checking", latest.state)
        assertEquals(2048L, latest.size)
        assertNull(changed.discover("a", "tree", STABILITY_DELAY_MS + 1, latest))
        assertEquals("Queued", changed.discover("a", "tree", STABILITY_DELAY_MS * 2, latest)?.state)
    }

    @Test
    fun unknownOrEmptyFilesNeverTransferAndLargeSizesStay64Bit() {
        val empty = file.copy(size = -1)
        val observed = empty.entry("a", "tree", 0, "Checking")
        assertEquals("Needs attention", empty.discover("a", "tree", STABILITY_DELAY_MS, observed)?.state)
        val bounded = Capabilities(listOf("multipart-form"), 5_000_000_000L, 1024, listOf("m4a"), 8_388_608L)
        assertNull(chooseUploadMode(bounded, -1))
        assertNull(chooseUploadMode(bounded, 1025))
        assertEquals("multipart-form", chooseUploadMode(bounded, 1024))
        val direct = bounded.copy(uploadModes = listOf("direct-multipart", "multipart-form"))
        assertEquals("direct-multipart", chooseUploadMode(direct, 4_000_000_000L))
        assertNull(chooseUploadMode(direct, 5_000_000_001L))
    }

    @Test
    fun transientErrorsRetainIdentityQuotaRequiresAction() {
        val active = row.copy(requestKey = "request-1", externalId = "stable", sessionId = "upload-1")
        val delayed = active.afterFailure(ApiException(429, "rate_limited", 120), 200)
        assertEquals(120200L, delayed.retryAt)
        assertEquals("request-1", delayed.requestKey)
        assertEquals("upload-1", delayed.sessionId)
        assertEquals("stable", delayed.externalId)
        assertEquals("Retrying", delayed.state)
        assertEquals("Needs attention", active.afterFailure(ApiException(403, "storage_quota_exceeded"), 200).state)
    }
}
