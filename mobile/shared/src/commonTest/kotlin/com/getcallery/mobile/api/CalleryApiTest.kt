package com.getcallery.mobile.api

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.Url
import io.ktor.http.headersOf
import io.ktor.utils.io.writeFully
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

// All domains, file contents and credentials here are synthetic fixtures.
class CalleryApiTest {
    private val server = "https://instance.example"
    private val metadata = UploadMetadata("fixture.wav", 6, "android", "fixture-id")

    @Test
    fun originAndStorageValidation() {
        assertEquals(server, normalizeOrigin(" HTTPS://INSTANCE.EXAMPLE:443/ "))
        assertEquals("$server:8443", normalizeOrigin("$server:8443"))
        for (url in listOf("http://local.test", "https://", "https://a@b", "$server/path",
            "$server#other", "$server?next=a", "$server:65536", "$server\\@evil.example")) {
            assertFailsWith<IllegalArgumentException> { normalizeOrigin(url) }
        }
        for (url in listOf("file:///data", "http://local.test", "https://a@b/audio", "$server/audio#fragment")) {
            assertFailsWith<ApiException> { checkStorageUrl(url) }
        }
    }

    @Test
    fun registrationUsesInstanceDiscoveryAndKeepsOlderServersCompatible() = runTest {
        for (usage in listOf(false, true)) {
            val redirect = "com.getcallery.mobile://oauth/callback"
            val issuer = "$server/api/auth"
            val scope = if (usage) "account:usage" else "recordings:read"
            val engine = MockEngine { request ->
                assertNull(request.headers[HttpHeaders.Authorization])
                when (request.url.encodedPath) {
                    "/.well-known/oauth-authorization-server/api/auth" -> respond(
                        """{"issuer":"$issuer","authorization_endpoint":"$issuer/oauth2/authorize",
                        "registration_endpoint":"$issuer/oauth2/register","token_endpoint":"$issuer/oauth2/token",
                        "code_challenge_methods_supported":["S256"],"scopes_supported":["$scope"]}"""
                    )
                    "/api/auth/oauth2/register" -> {
                        val body = request.body.toByteArray().decodeToString()
                        assertTrue(body.contains("recordings:upload"))
                        assertTrue(body.contains("native"))
                        assertEquals(usage, "account:usage" in body)
                        respond("""{"client_id":"client"}""")
                    }
                    "/api/auth/oauth2/token" -> {
                        val body = request.body.toByteArray().decodeToString()
                        assertTrue("client_id=client" in body)
                        assertTrue("resource=" in body)
                        assertFalse("client_secret" in body)
                        assertTrue("code_verifier=verifier" in body || "refresh_token=rotating" in body)
                        respond("""{"access_token":"sample","refresh_token":"rotating","expires_in":900}""")
                    }
                    else -> error("Unexpected OAuth endpoint")
                }
            }
            HttpClient(engine) { followRedirects = false }.use { http ->
                val oauth = CalleryOAuth(http, server)
                val registration = oauth.registerClient(redirect)
                assertEquals(usage, registration.usageSupported)
                val url = Url(oauth.authorizationUrl(registration.clientId, redirect, "nonce", "challenge", usage))
                assertEquals("S256", url.parameters["code_challenge_method"])
                assertEquals("nonce", url.parameters["state"])
                assertEquals("$server/api/v1", url.parameters["resource"])
                assertEquals(usage, "account:usage" in url.parameters["scope"].orEmpty())
                val tokens = oauth.exchange("client", redirect, "code", "verifier")
                assertEquals(900L, oauth.refresh("client", requireNotNull(tokens.refreshToken)).expiresIn)
            }
        }
    }

    @Test
    fun accountProjectionIsOptionalAndLargeAllowancesSurviveDecoding() = runTest {
        var managed = false
        val engine = MockEngine { request ->
            assertEquals("/api/v1/me", request.url.encodedPath)
            val plan = if (managed) ""","plan":{"name":"Standard","status":"ending",
                "accessUntil":"2027-01-01T00:00:00.000Z","transcriptionUsed":106,
                "transcriptionReserved":15,"transcriptionAllocation":1800,"storageAllowance":5368709120}""" else ""
            respond("""{"data":{"user":{"id":"owner","name":"Example"},"scopes":["recordings:read"],
                "storageUsed":123,"storageAllocation":4096,"processing":{"mode":"manual"}$plan}}""")
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, server) { "fixture" }
            assertNull(api.me().plan)
            managed = true
            val plan = requireNotNull(api.me().plan)
            assertEquals("ending", plan.status)
            assertEquals(5_368_709_120.0, plan.storageAllowance)
            assertEquals(15.0, plan.transcriptionReserved)
        }
    }

    @Test
    fun accountAndPlanAcceptFractionalQuotas() = runTest {
        val engine = MockEngine { request ->
            assertEquals("/api/v1/me", request.url.encodedPath)
            respond("""{"data":{"user":{"id":"owner"},"scopes":["recordings:read"],
                "storageUsed":123.5,"storageAllocation":1181116006.4,"processing":{"mode":"manual"},
                "plan":{"name":"Standard","status":"active","transcriptionUsed":106.25,
                "transcriptionReserved":15.5,"transcriptionAllocation":600.5,"storageAllowance":1181116006.4}}}""")
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val account = CalleryApi(http, server) { "fixture" }.me()
            assertEquals(123.5, account.storageUsed)
            assertEquals(1_181_116_006.4, account.storageAllocation)
            val plan = requireNotNull(account.plan)
            assertEquals(106.25, plan.transcriptionUsed)
            assertEquals(15.5, plan.transcriptionReserved)
            assertEquals(600.5, plan.transcriptionAllocation)
            assertEquals(1_181_116_006.4, plan.storageAllowance)
        }
    }

    @Test
    fun completedSessionIsRecoveredWithoutOpeningTheSource() = runTest {
        val engine = MockEngine { request ->
            assertEquals("/api/v1/uploads/u", request.url.encodedPath)
            assertEquals(HttpMethod.Get, request.method)
            respond("""{"data":{"id":"u","fileSize":6,"state":"completed","recordingId":"r"}}""")
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, server) { "fixture" }
            val source = UploadSource { _, _, _ -> error("Completed uploads must not read the file") }
            assertEquals("r", api.upload(metadata, "key", "direct-multipart", source, "u"))
        }
    }

    @Test
    fun reconnectResumesOnlyMissingRangesAndNeverSendsAuthorizationToStorage() = runTest {
        val requested = mutableListOf<Pair<Long, Long>>()
        val sent = mutableListOf<Long>()
        var verified = false
        val source = object : UploadSource {
            override suspend fun writeRange(offset: Long, length: Long, output: io.ktor.utils.io.ByteWriteChannel) {
                requested += offset to length
                output.writeFully("abcdef".encodeToByteArray(), offset.toInt(), (offset + length).toInt())
            }
            override suspend fun verify() { verified = true }
        }
        val engine = MockEngine { request ->
            if (request.url.host == "storage.example") {
                assertNull(request.headers[HttpHeaders.Authorization])
                assertEquals(HttpMethod.Put, request.method)
                assertEquals(2L, request.body.contentLength)
                assertEquals("ef", request.body.toByteArray().decodeToString())
                respond("")
            } else {
                assertEquals("Bearer fixture", request.headers[HttpHeaders.Authorization])
                val result = when (request.url.encodedPath) {
                    "/api/v1/uploads/u" -> """{"id":"u","fileSize":6,"state":"uploading","partCount":2,"partSize":4,
                        "parts":[{"partNumber":1,"size":4}]}"""
                    "/api/v1/uploads/u/parts" -> {
                        assertEquals("""{"partNumbers":[2]}""", request.body.toByteArray().decodeToString())
                        """{"parts":[{"partNumber":2,"method":"PUT","url":"https://storage.example/part","size":2}]}"""
                    }
                    "/api/v1/uploads/u/complete" -> {
                        assertTrue(verified)
                        """{"id":"u","fileSize":6,"state":"completed","recordingId":"recording"}"""
                    }
                    else -> error("Unexpected upload endpoint")
                }
                respond("""{"success":true,"data":$result}""")
            }
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, server) { "fixture" }
            val result = api.upload(metadata, "key", "direct-multipart", source, "u", onProgress = { sent += it })
            assertEquals("recording", result)
            assertEquals(listOf(4L to 2L), requested)
            assertEquals(listOf(4L, 6L), sent)
        }
    }

    @Test
    fun multipartStreamsMetadataFirstAndPreservesRetryKey() = runTest {
        val engine = MockEngine { request ->
            assertEquals("key", request.headers["Idempotency-Key"])
            val bytes = request.body.toByteArray()
            val body = bytes.decodeToString()
            assertEquals(bytes.size.toLong(), request.body.contentLength)
            assertTrue("name=\"metadata\"" in body)
            assertTrue(body.indexOf("fixture.wav") in 0 until body.indexOf("name=\"file\""))
            assertTrue("\r\n\r\nabcdef\r\n--" in body)
            respond("""{"data":{"id":"u","fileSize":6,"state":"completed","recordingId":"r"}}""")
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val source = UploadSource { offset, length, output ->
                assertEquals(0L, offset)
                assertEquals(6L, length)
                output.writeFully("abcdef".encodeToByteArray())
            }
            assertEquals("r", CalleryApi(http, server) { "fixture" }.upload(metadata, "key", "multipart-form", source))
        }
    }

    @Test
    fun queryEscapingPagingSearchAndRedactedFailures() = runTest {
        val engine = MockEngine { request ->
            when (request.url.encodedPath) {
                "/api/v1/recordings" -> {
                    assertEquals("a & b", request.url.parameters["search"])
                    assertEquals(listOf("one", "two"), request.url.parameters.getAll("tags"))
                    assertNull(request.url.parameters["isStarred"])
                    respond("""{"data":{"recordings":[],"page":1,"totalCount":3,"totalPages":3}}""")
                }
                "/api/v1/recordings/search" -> {
                    assertFalse("null" in request.body.toByteArray().decodeToString())
                    respond("""{"data":{"recordings":[],"page":1,"totalCount":0,"mode":"fallback","hasMore":false}}""")
                }
                "/api/v1/me" -> respond(
                    """{"error":{"code":"rate_limited","message":"sensitive data"}}""",
                    HttpStatusCode.TooManyRequests, headersOf(HttpHeaders.RetryAfter, "45"),
                )
                else -> error("Unexpected API endpoint")
            }
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val api = CalleryApi(http, server) { "fixture" }
            assertTrue(api.recordings(search = "a & b", tags = listOf("one", "two")).hasMore)
            assertEquals("fallback", api.search("query").mode)
            val failure = assertFailsWith<ApiException> { api.me() }
            assertEquals("rate_limited", failure.code)
            assertEquals(45L, failure.retryAfterSeconds)
            assertFalse("sensitive" in failure.toString())
        }
    }
}
