package com.getcallery.mobile.api

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.*
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

class PersonalApiTest {
    @Test
    fun directoryAndFoldersKeepSearchAndCursorParametersSeparate() = runTest {
        val engine = MockEngine { request ->
            assertEquals("Bearer example", request.headers[HttpHeaders.Authorization])
            val params = request.url.parameters
            when (request.url.encodedPath) {
                "/api/v1/contacts" -> {
                    assertEquals("Ada & Jo", params["search"])
                    assertEquals("40", params["skip"])
                    respond("""{"data":{"contacts":[{"id":"a","name":"Ada","phoneNumbers":["123"]}],"totalCount":41,
                        "sync":{"connected":true,"status":"completed","duplicatePhoneIssues":[{"names":["Ada","Jo"],"phoneNumber":"123"}]}}}""")
                }
                "/api/v1/files" -> {
                    assertEquals(listOf("caller/one", "2026", "07"), params.getAll("folder"))
                    assertEquals("a+b=", params["cursor"])
                    respond("""{"data":{"items":[{"id":"a","name":"demo.wav","type":"file","recordingId":"rec","size":"1 MB",
                        "lastModified":"2026-07-02T00:00:00Z"}],"folderExists":true,"nextCursor":null}}""")
                }
                else -> error("Wrong endpoint")
            }
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, "https://example.invalid") { "example" }
            val directory = api.directory(" Ada & Jo ", 40)
            assertEquals(listOf("Ada", "Jo"), directory.sync.duplicatePhoneIssues.single().names)
            assertEquals("rec", api.files(listOf("caller/one", "2026", "07"), "a+b=").items.single().recordingId)
        }
    }

    @Test
    fun personalWritesNeverCarryAnAccountSelector() = runTest {
        val writes = mutableListOf<Pair<String, JsonObject>>()
        val engine = MockEngine { request ->
            assertEquals(HttpMethod.Post, request.method)
            val path = request.url.encodedPath.removePrefix("/api/v1/")
            writes += path to Json.parseToJsonElement(request.body.toByteArray().decodeToString()).jsonObject
            if (path == "preferences") respond("""{"data":{"email":"demo@example.invalid","company":false,"processing":{"autoTranscribe":false},"retention":"never","activityDigest":"weekly"}}""")
            else respond("""{"data":{"success":true}}""")
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, "https://example.invalid") { "example" }
            val patch = buildJsonObject { putJsonObject("notificationSettings") { put("activityDigest", "weekly") } }
            assertEquals("weekly", api.updatePreferences(patch).activityDigest)
            api.markRead("abc")
            api.markRead()
            api.clearInbox()
            api.syncContacts(true)
            api.requestExport("abc")
            assertEquals(listOf(
                "preferences" to patch,
                "notifications/read" to buildJsonObject { put("id", "abc") },
                "notifications/read" to buildJsonObject { put("all", true) },
                "notifications/clear" to buildJsonObject { put("confirm", true) },
                "contacts/disconnect" to buildJsonObject {},
                "exports" to buildJsonObject { put("jobId", "abc") },
            ), writes)
        }
    }

    @Test
    fun disablingAutomaticProcessingPreservesFallbackAndInheritedProvider() {
        val saved = ProcessOptions(true, longRecordingProvider = "soniox")
        assertEquals(Json.parseToJsonElement("""{"transcriptionSettings":{"autoTranscribe":false}}"""),
            saved.changes(false, "gemini", "gemini", "soniox"))
        val custom = saved.copy(defaultProvider = "gemini", defaultModel = "custom-gemini")
        assertEquals(Json.parseToJsonElement(
            """{"transcriptionSettings":{"defaultProvider":"elevenlabs","defaultModel":"","longRecordingProvider":"none"}}"""),
            custom.changes(true, "elevenlabs", "gemini", "none"))
        assertEquals(Json.parseToJsonElement("""{"transcriptionSettings":{"longRecordingProvider":"none"}}"""),
            custom.changes(true, "gemini", "gemini", "none"))
    }

    @Test
    fun archivePartsRemainBoundToTheSelectedJobWhenAnExportIsReplaced() = runTest {
        val engine = MockEngine { request ->
            assertEquals("/api/v1/exports", request.url.encodedPath)
            respond("""{"data":{"job":{"id":"current","status":"completed","missingAudio":2,"retryAvailable":true,
                "createdAt":"2026-07-02T00:00:00Z","progress":100,
                "parts":[{"url":"https://example.invalid/current","expiresAt":"2026-07-04T00:00:00Z"}],
                "previousArchive":{"id":"previous","createdAt":"2026-07-01T00:00:00Z",
                "parts":[{"url":"https://example.invalid/previous","expiresAt":"2026-07-04T00:00:00Z"}]}}}}""")
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val job = requireNotNull(CalleryApi(http, "https://example.invalid") { "example" }.exportStatus())
            assertEquals(2, job.missingAudio)
            assertEquals(true, job.retryAvailable)
            assertEquals("https://example.invalid/current", job.partUrl("current", 0))
            assertEquals("https://example.invalid/previous", job.partUrl("previous", 0))
            assertNull(job.partUrl("disappeared", 0))
            assertNull(job.partUrl("previous", 1))
        }
    }

    @Test
    fun archiveValidatesPreviousDownloadLinksBeforeDisplayingThem() = runTest {
        val engine = MockEngine {
            respond("""{"data":{"job":{"id":"new","status":"pending","createdAt":"2026-07-02T00:00:00Z",
                "progress":0,"parts":[],"previousArchive":{"id":"old","createdAt":"2026-07-01T00:00:00Z",
                "parts":[{"url":"http://example.invalid/archive","expiresAt":"2026-07-04T00:00:00Z"}]}}}}""")
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, "https://example.invalid") { "example" }
            val error = assertFailsWith<ApiException> { api.exportStatus() }
            assertEquals("invalid_storage_url", error.code)
        }
    }
}
