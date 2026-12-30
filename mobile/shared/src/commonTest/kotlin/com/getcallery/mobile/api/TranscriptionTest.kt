package com.getcallery.mobile.api

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import kotlinx.coroutines.test.runTest
import kotlin.test.*

class TranscriptionTest {
    private val server = "https://example.test"
    private val number = "afb12243-c965-4700-95af-28f3fe344761"
    private val provider = Provider("gemini", "Gemini", 1.5)
    private val call = BatchCall("a", "Sample", "a.wav", 16.0)
    private val batch = TranscriptionBatch("draft", "Sample", "gemini", "draft",
        listOf("a"), listOf(call), 0, 0, model = "example")

    @Test
    fun holdMustBeConfirmedBeforeSendingAudio() = runTest {
        val engine = MockEngine { request ->
            when (request.url.encodedPath) {
                "/api/v1/transcription/imports" -> respond("""{"data":{"mode":"normal","importId":"$number"}}""")
                "/api/v1/uploads" -> {
                    assertTrue("$number" in request.body.toByteArray().decodeToString())
                    respond("""{"data":{"id":"u","state":"uploading","fileSize":123}}""")
                }
                else -> error("Unexpected upload request")
            }
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, server) { "fixture" }
            assertEquals("import_hold_mismatch", assertFailsWith<ApiException> { api.createHeldImport() }.code)
            val upload = UploadMetadata("a.wav", 123, "test", "a", bulkImportId = number)
            val source = UploadSource { _, _, _ -> error("Unexpected file access") }
            assertEquals("import_hold_mismatch", assertFailsWith<ApiException> {
                api.upload(upload, "key", "direct-multipart", source)
            }.code)
        }
    }

    @Test
    fun draftsDoNotApproveProcessingAndRetriesRequireReview() = runTest {
        val bodies = mutableListOf<String>()
        val engine = MockEngine { request ->
            bodies += request.body.toByteArray().decodeToString()
            respond("""{"data":{"success":true}}""")
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, server) { "fixture" }
            assertEquals(45.0, listOf(call).weightedSeconds(provider))
            assertEquals(38.0, listOf(call.copy(providerWeights = mapOf("gemini" to 38.0))).weightedSeconds(provider))
            assertFailsWith<IllegalArgumentException> {
                api.saveDraft("Example", listOf(call.copy(providerWeights = emptyMap())), provider)
            }
            assertFailsWith<IllegalArgumentException> {
                api.saveDraft("Example", listOf(call, call.copy(id = "b", dateKey = "2024-02-01")), provider)
            }
            api.saveDraft("Example", listOf(call), provider)
            api.approveBatch(batch, ProcessingAction.Start, provider, false)
            val retry = batch.copy(status = "needs_review", recordings = listOf(call.copy(jobState = "needs_review")))
            assertFailsWith<IllegalArgumentException> { api.approveBatch(retry, ProcessingAction.Retry, provider, false) }
            api.approveBatch(retry, ProcessingAction.Retry, provider, true)
            assertEquals(3, bodies.size)
            assertFalse("approveProcessing" in bodies[0])
            assertTrue("\"approveProcessing\":true" in bodies[1])
            assertTrue("\"reviewedMultiplier\":1.5" in bodies[1])
            assertTrue("\"acknowledgeProviderOutcome\":true" in bodies[2])
        }
    }

    @Test
    fun liveProgressPreservesMetadataAndOnlyRequestsRunningBatches() = runTest {
        val engine = MockEngine { request ->
            assertEquals("/api/v1/transcription/progress", request.url.encodedPath)
            assertEquals(listOf("running"), request.url.parameters.getAll("id"))
            respond("""{"data":{"batches":[{"id":"running","status":"completed","completedCount":1,
                "failedCount":0,"recordings":[{"id":"a","status":"completed","jobState":"completed"}]}]}}""")
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, server) { "fixture" }
            val workspace = TranscriptionWorkspace(emptyList(), listOf(batch, batch.copy(id = "running", status = "running")),
                listOf(provider), 0, 2)
            val result = api.refreshProgress(workspace)
            assertEquals(listOf("draft", "completed"), result.batches.map { it.status })
            assertEquals("a.wav", result.batches.last().recordings.single().fileName)
            assertEquals(1, result.batches.last().completedCount)
        }
    }

    @Test
    fun pausedAndReviewBatchesStillTrackProviderSubmissions() = runTest {
        val engine = MockEngine { request ->
            assertEquals(listOf("paused", "review"), request.url.parameters.getAll("id"))
            respond("""{"data":{"batches":[
                {"id":"paused","status":"paused","completedCount":1,"failedCount":0,
                    "recordings":[{"id":"a","status":"completed","jobState":"completed"}]},
                {"id":"review","status":"needs_review","completedCount":0,"failedCount":1,
                    "recordings":[{"id":"a","status":"failed","jobState":"failed"}]}
            ]}}""")
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, server) { "fixture" }
            val active = listOf(
                batch.copy(id = "paused", status = "paused", recordings = listOf(call.copy(jobState = "submitted"))),
                batch.copy(id = "review", status = "needs_review", recordings = listOf(call.copy(jobState = "running"))),
                batch.copy(id = "idle", status = "paused", recordings = listOf(call.copy(jobState = "pending"))),
            )
            val updated = api.refreshProgress(TranscriptionWorkspace(emptyList(), active, listOf(provider), 0, 3))
            assertEquals(1, updated.batches.first().completedCount)
            assertEquals(1, updated.batches[1].failures.size)
            assertFalse(updated.batches.any { it.awaitsProgress })
        }
    }

    @Test
    fun paginationRejectsChangedProviderChargesAndMissingProgress() = runTest {
        val engine = MockEngine { request ->
            when (request.url.encodedPath) {
                "/api/v1/transcription/workspace" -> {
                    assertEquals("cursor", request.url.parameters["waitingAfter"])
                    assertEquals("end", request.url.parameters["batchesAfter"])
                    respond("""{"data":{"waiting":[],"batches":[],"waitingTotal":1,"batchesTotal":1,
                        "providers":[{"id":"gemini","name":"Gemini","multiplier":2}]}}""")
                }
                "/api/v1/transcription/progress" -> respond("""{"data":{"batches":[]}}""")
                else -> error("Unexpected endpoint")
            }
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, server) { "fixture" }
            val previous = TranscriptionWorkspace(listOf(call.copy(providerWeights = mapOf("gemini" to 45.0))),
                listOf(batch.copy(status = "running")), listOf(provider), 1, 1, waitingNextCursor = "cursor")
            assertEquals("workspace_changed", assertFailsWith<ApiException> { api.transcriptionWorkspace(previous) }.code)
            assertEquals("workspace_changed", assertFailsWith<ApiException> { api.refreshProgress(previous) }.code)
        }
    }

    @Test
    fun mixedRetryEstimateExcludesCompletedAndSavedTranscripts() {
        val retry = batch.copy(status = "needs_review", recordings = listOf(
            call.copy(id = "done", jobState = "completed"),
            call.copy(id = "summary", jobState = "failed",
                processingStatus = ProcessingStatus("summary", "failed", retryAction = "resume_enrichment")),
            call.copy(id = "audio", jobState = "failed",
                processingStatus = ProcessingStatus("transcription", "failed", retryAction = "retry_transcription")),
            call.copy(id = "waiting", jobState = "pending"),
        ))
        assertEquals(listOf("summary", "audio"), retry.failures.map { it.id })
        assertEquals(listOf("audio", "waiting"), retry.audioForReview.map { it.id })
        assertEquals(90.0, retry.audioForReview.weightedSeconds(provider))
    }

    @Test
    fun indexingPreviewIsFreeOfApproval() = runTest {
        val engine = MockEngine { request ->
            val body = request.body.toByteArray().decodeToString()
            assertTrue("\"tags\":[\"sample\"]" in body)
            if ("approveProcessing" in body) {
                assertTrue("\"approvedMaximum\":5" in body)
                respond("""{"data":{"queued":5,"needsReview":0,"alreadyReady":0}}""")
            } else {
                assertFalse("approvedMaximum" in body)
                respond("""{"data":{"status":{"available":5,"queued":0,"running":0,"needsReview":0,"ready":true,"batchSize":100}}}""")
            }
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, server) { "fixture" }
            val scope = IndexingScope("active", tags = listOf("sample"))
            assertFailsWith<IllegalArgumentException> { api.approveIndexing(scope, 101) }
            assertEquals(5, api.approveIndexing(scope, api.indexingStatus(scope).available).queued)
        }
    }
}
