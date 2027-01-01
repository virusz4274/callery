package com.getcallery.mobile.sync

import com.getcallery.mobile.api.CalleryApi
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import io.ktor.utils.io.ByteWriteChannel
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TransferRecoveryTest {
    private val capabilities = """{"data":{"uploadModes":["direct-multipart"],"maxFileSize":50,"simpleUploadMaxFileSize":10,"formats":["wav"],"partSize":8}}"""
    private val row = LocalFile("document", "fixture.wav", 6, 1).entry("owner", null, 1, "Uploading").copy(
        externalId = "fingerprint", requestKey = "first", sessionId = "session", mode = "direct-multipart",
    )
    private val held = row.copy(bulkImportId = "3aa3933c-d4ca-4fbf-bfcf-ff39cf6292bd")

    private class Source(private val id: String?) : RecordingSource {
        var reads = 0
        override suspend fun fingerprint(): String {
            reads++
            return id ?: throw LocalRecordingUnavailable()
        }

        override suspend fun writeRange(offset: Long, length: Long, output: ByteWriteChannel) {
            error("No audio should be transferred")
        }
    }

    private suspend fun attempt(http: HttpClient, item: QueueEntry, source: Source): QueueEntry {
        var checkpoint = item
        val api = CalleryApi(http, "https://instance.example") { "fixture" }
        Transfer(api, { 100L }, { "second" }) { checkpoint = it }.run(item, source)
        return checkpoint
    }

    @Test
    fun lostReceiptCanBeRecoveredAfterMovingTheOriginalButNotWithAnIncorrectSessionOrSize() = runTest {
        val source = Source(null)
        for ((id, size) in listOf("session" to 6, "other" to 6, "session" to 7)) {
            val engine = MockEngine { request ->
                when (request.url.encodedPath) {
                    "/api/v1/capabilities" -> respond(capabilities)
                    "/api/v1/uploads/session" -> respond("""{"data":{"id":"$id","state":"completed","fileSize":$size,"recordingId":"receipt"}}""")
                    else -> error("Unexpected transfer")
                }
            }
            HttpClient(engine) { followRedirects = false }.use { http ->
                val result = attempt(http, row, source)
                if (id == "session" && size == 6) assertEquals("receipt", result.recordingId)
                else {
                    assertNull(result.recordingId)
                    assertEquals("Needs attention", result.state)
                }
            }
        }
        assertEquals(0, source.reads)
    }

    @Test
    fun activeResumeChecksLocalIdentityBeforeSigningAdditionalParts() = runTest {
        val source = Source("changed")
        val engine = MockEngine { request ->
            when (request.url.encodedPath) {
                "/api/v1/capabilities" -> respond(capabilities)
                "/api/v1/uploads/session" -> respond("""{"data":{"id":"session","state":"uploading","fileSize":6,"partCount":1,"partSize":8}}""")
                else -> error("Changed audio must not be signed or uploaded")
            }
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val result = attempt(http, row, source)
            assertEquals("Needs attention", result.state)
            assertEquals(1, source.reads)
            assertNull(result.recordingId)
        }
    }

    @Test
    fun replacementConnectionMustRecheckTheImportHoldBeforeRecordingSuccess() = runTest {
        val source = Source("fingerprint")
        val engine = MockEngine { request ->
            when (request.url.encodedPath) {
                "/api/v1/capabilities" -> respond(capabilities)
                "/api/v1/uploads/session" -> respond("""{"error":{"code":"not_found"}}""", HttpStatusCode.NotFound)
                "/api/v1/uploads" -> {
                    assertEquals("second", request.headers["Idempotency-Key"])
                    val payload = request.body.toByteArray().decodeToString()
                    assertTrue(payload.contains("\"bulkImportId\":\"${held.bulkImportId}\""))
                    assertTrue(payload.contains("\"externalId\":\"fingerprint\""))
                    respond("""{"data":{"id":"replacement","fileSize":6,"recordingId":"already-held","state":"completed","bulkImportId":"${held.bulkImportId}"}}""")
                }
                else -> error("A recording list cannot confirm a held import")
            }
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val retry = attempt(http, held, source)
            assertEquals("Retrying", retry.state)
            assertNull(retry.requestKey)
            assertNull(retry.sessionId)
            assertEquals(held.bulkImportId, retry.bulkImportId)
            assertEquals("already-held", attempt(http, retry, source).recordingId)
        }
    }

    @Test
    fun failedReceiptLookupDefersOnlyTheExpiredTransfer() = runTest {
        val source = Source(null)
        val engine = MockEngine { request ->
            when (request.url.encodedPath) {
                "/api/v1/capabilities" -> respond(capabilities)
                "/api/v1/uploads/session" -> respond("""{"error":{"code":"not_found"}}""", HttpStatusCode.NotFound)
                "/api/v1/recordings" -> respond(
                    """{"error":{"code":"rate_limited"}}""", HttpStatusCode.TooManyRequests,
                    headersOf(HttpHeaders.RetryAfter, "90"),
                )
                "/api/v1/uploads/next" -> respond(
                    """{"data":{"id":"next","state":"completed","fileSize":6,"recordingId":"next-receipt"}}""",
                )
                else -> error("Unexpected transfer")
            }
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val retry = attempt(http, row, source)
            assertEquals("Retrying", retry.state)
            assertEquals(90_100L, retry.retryAt)
            assertEquals(row.sessionId, retry.sessionId)
            assertEquals(row.requestKey, retry.requestKey)
            assertEquals(row.externalId, retry.externalId)
            assertEquals("next-receipt", attempt(http, row.copy(sessionId = "next"), source).recordingId)
            assertEquals(0, source.reads)
        }
    }
}
