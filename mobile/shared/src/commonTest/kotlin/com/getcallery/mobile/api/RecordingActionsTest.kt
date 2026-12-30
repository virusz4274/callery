package com.getcallery.mobile.api

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

// Synthetic detail only. These tests make no network requests.
class RecordingActionsTest {
    private val revision = "a".repeat(64)
    private val recording = """{"id":"r","fileName":"example.wav","fileSize":3,"recordedAt":"2026-01-01T00:00:00Z",
        "tags":["a"],"speakerNames":{"one":"Alex"},"transcriptRevision":"$revision","transcriptVersion":3,
        "transcript":[{"speakerId":"one","text":"First","transliteratedText":"Alternative"},
        {"speakerId":"two","text":"Second"},{"speakerId":"one","text":"Third"}]}"""

    @Test
    fun readerKeepsSegmentIndicesNamesAndFallbackText() {
        val detail = Json.decodeFromString<Recording>(recording)
        assertEquals(listOf(0, 1, 2), detail.passages(true).map { it.segmentIndex })
        assertEquals(listOf("Alex", "Speaker 2", "Alex"), detail.passages(false).map { it.speakerLabel })
        assertEquals(listOf("Alternative", "Second", "Third"), detail.passages(true).map { it.text })
        assertEquals("First", detail.passages(false).first().text)
    }

    @Test
    fun liveKeywordExcerptsWithBlankRevisionsStillOpenAtTheirAnchor() {
        val detail = Json.decodeFromString<Recording>(recording)
        val keyword = SearchMatch("eco", 1, "", offset = 2)
        assertTrue(detail.matchesTranscript(keyword))
        assertFalse(detail.matchesTranscript(keyword.copy(offset = 5)))
        assertFalse(detail.matchesTranscript(keyword.copy(text = "old text")))
        assertFalse(detail.matchesTranscript(keyword.copy(segmentIndex = 4)))
        val indexed = SearchMatch("A passage spanning multiple segments", 0, "$revision.3")
        assertTrue(detail.matchesTranscript(indexed))
        assertFalse(detail.matchesTranscript(indexed.copy(transcriptRevision = "$revision.2")))
        assertFalse(detail.matchesTranscript(indexed.copy(transcriptRevision = revision)))
    }

    @Test
    fun playbackHighlightStopsAtGapsAndReturnsToOverlappingSpeech() {
        val parts = listOf(
            TranscriptSegment(text = "One", start = 0.0, end = 3.0),
            TranscriptSegment(text = "No timestamp"),
            TranscriptSegment(text = "Two", start = 5.0),
            TranscriptSegment(text = "Three", start = 8.0, end = 14.0),
            TranscriptSegment(text = "Four", start = 10.0, end = 12.0),
        )
        assertEquals(listOf(0, -1, -1, 2, 3, 4, 3, -1),
            listOf(0.0, 3.0, 4.0, 7.0, 8.0, 10.0, 12.0, 14.0).map { parts.activePassage(it) })
        assertEquals(-1, parts.take(3).activePassage(8.0, 8.0))
    }

    @Test
    fun findCountsRepeatedHitsInOnePassageAndUsesTheDisplayedScript() {
        val detail = Json.decodeFromString<Recording>(recording)
        val parts = listOf(TranscriptSegment(text = "Hello hello [price] മലയാളം"))
        assertEquals(listOf(TranscriptHit(0, 0, 5), TranscriptHit(0, 6, 11)), parts.findInTranscript("hello"))
        assertEquals(1, parts.findInTranscript("[price]").size)
        assertEquals(1, parts.findInTranscript("മലയാളം").size)
        assertTrue(parts.findInTranscript("   ").isEmpty())
        assertTrue(detail.passages(false).findInTranscript("alternative").isEmpty())
        assertEquals(1, detail.passages(true).findInTranscript("alternative").size)
    }

    @Test
    fun writesFenceOnlyTheFieldsBeingEdited() = runTest {
        val bodies = mutableListOf<String>()
        val engine = MockEngine { request ->
            assertEquals("Bearer example", request.headers[HttpHeaders.Authorization])
            assertEquals(HttpMethod.Post, request.method)
            bodies += request.body.toByteArray().decodeToString()
            when (request.url.encodedPath) {
                "/api/v1/recordings/r/transcript/refresh" -> respond("""{"data":{"message":"queued"}}""")
                "/api/v1/recordings/r/transcribe" -> respond("""{"data":{"jobId":"1","recordingId":"r","state":"pending"}}""")
                "/api/v1/recordings/r/organize", "/api/v1/recordings/r/transcript" -> respond("""{"data":$recording}""")
                else -> error("Unexpected write")
            }
        }
        HttpClient(engine) { followRedirects = false }.use { client ->
            val api = CalleryApi(client, "https://instance.example") { "example" }
            val original = Json.decodeFromString<Recording>(recording)
            api.organize(original, isStarred = false)
            api.organize(original, tags = emptyList())
            api.correct(original, 0, text = "Corrected", speakerName = "")
            api.correct(original, 1, reset = true)
            api.refreshTranscript(original, RefreshMode.Search)
            api.transcribe("r", provider = "soniox", replaceTranscriptEdits = original)
            assertFailsWith<IllegalArgumentException> { api.transcribe("other", replaceTranscriptEdits = original) }
        }
        val expected = listOf(
            """{"isStarred":false}""",
            """{"tags":[],"expectedTags":["a"]}""",
            """{"expectedRevision":"$revision","expectedVersion":3,"changes":[{"index":0,"text":"Corrected"}],"speakerNames":{"one":""}}""",
            """{"expectedRevision":"$revision","expectedVersion":3,"changes":[{"index":1,"reset":true}]}""",
            """{"expectedRevision":"$revision","mode":"search"}""",
            """{"provider":"soniox","reprocess":true,"replaceTranscriptEdits":{"expectedRevision":"$revision","expectedVersion":3}}""",
        )
        assertEquals(expected.map { Json.parseToJsonElement(it) }, bodies.map { Json.parseToJsonElement(it) })
    }

    @Test
    fun sharingAndDeletionAreScopedToOneRecording() = runTest {
        val expiration = "2027-03-02T13:00:00Z"
        val link = """{"id":"s","url":"https://instance.example/s/example","createdAt":"2027-03-01T13:00:00Z",
            "expiresAt":"$expiration","status":"active"}"""
        val engine = MockEngine { request ->
            assertEquals("Bearer example", request.headers[HttpHeaders.Authorization])
            when (request.method to request.url.encodedPath) {
                HttpMethod.Post to "/api/v1/recordings/r/shares" -> {
                    assertEquals("""{"expiresAt":"$expiration"}""", request.body.toByteArray().decodeToString())
                    respond("""{"data":$link}""")
                }
                HttpMethod.Get to "/api/v1/recordings/r/shares" -> respond("""{"data":{"shares":[$link]}}""")
                HttpMethod.Delete to "/api/v1/recordings/r/shares/s" -> respond("""{"data":{"revoked":true}}""")
                HttpMethod.Delete to "/api/v1/recordings/r" -> respond("""{"data":{"id":"r","state":"pending"}}""")
                else -> error("Unexpected request")
            }
        }
        HttpClient(engine) { followRedirects = false }.use { client ->
            val api = CalleryApi(client, "https://instance.example") { "example" }
            assertEquals("s", api.createShare("r", expiration).id)
            val share = api.shares("r").single()
            assertEquals(expiration, share.expiresAt)
            api.revokeShare("r", share.id)
            assertFailsWith<IllegalArgumentException> { api.revokeShare("r", "../s") }
            assertEquals("pending", api.deleteRecording("r").state)
        }
    }
}
