package com.getcallery.mobile.auth

import android.content.Intent
import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.getcallery.mobile.api.ApiException
import com.getcallery.mobile.api.Me
import com.getcallery.mobile.api.Processing
import com.getcallery.mobile.api.RegisteredClient
import com.getcallery.mobile.api.User
import java.io.File
import java.security.KeyStore
import java.util.UUID
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import io.ktor.http.HttpHeaders
import io.ktor.http.parseQueryString
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Synthetic sessions use a unique test file and Keystore alias, never the app's own login. */
@RunWith(AndroidJUnit4::class)
class CredentialVaultTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val alias = "callery.test.${UUID.randomUUID()}"
    private val file = File(context.noBackupFilesDir, alias)
    private val origin = "https://callery.example.invalid"
    private val client = RegisteredClient("synthetic-client", usageSupported = true)
    private val me = Me(User("fixture"), listOf("recordings:read"), 0.0, 100.0, Processing("manual"))

    private fun vault() = CredentialVault(context, alias)
    private fun manager() = SessionManager(context, vault())

    @After
    fun cleanup() = vault().clear()

    @Test
    fun reviewKeepsPendingAuthorizationAcrossRotationAndUpgradesTheSameUser() = runBlocking {
        reviewWithBrowserReturn("fixture")
    }

    @Test
    fun reviewRejectsADifferentUserAndRetainsTheRotatedOriginalLogin() = runBlocking {
        reviewWithBrowserReturn("other")
    }

    private suspend fun reviewWithBrowserReturn(approvedUser: String) {
        val issuer = "$origin/api/auth"
        val endpoint = "$issuer/oauth2"
        val callback = "${context.packageName}://oauth/callback"
        vault().save(SavedLogin(origin, client, credentials = Credentials(me, "expired", "first", 0L)))
        var challenge: String? = null
        var revoked: String? = null
        val engine = MockEngine { request ->
            assertEquals("callery.example.invalid", request.url.host)
            when (request.url.encodedPath) {
                "/.well-known/oauth-authorization-server/api/auth" -> respond(
                    """{"issuer":"$issuer","authorization_endpoint":"$endpoint/authorize",
                    "registration_endpoint":"$endpoint/register","token_endpoint":"$endpoint/token",
                    "code_challenge_methods_supported":["S256"],"scopes_supported":["recordings:edit"]}"""
                )
                "/api/auth/oauth2/register" -> {
                    assertTrue("recordings:edit" in request.body.toByteArray().decodeToString())
                    respond("""{"client_id":"upgrade"}""")
                }
                "/api/auth/oauth2/token" -> {
                    val fields = parseQueryString(request.body.toByteArray().decodeToString())
                    when (fields["grant_type"]) {
                        "refresh_token" -> {
                            assertEquals(client.clientId, fields["client_id"])
                            assertEquals("first", fields["refresh_token"])
                            respond("""{"access_token":"rotated","refresh_token":"second","expires_in":900}""")
                        }
                        "authorization_code" -> {
                            assertEquals("upgrade", fields["client_id"])
                            assertEquals(challenge, digest(checkNotNull(fields["code_verifier"])))
                            respond("""{"access_token":"approved","refresh_token":"replacement","expires_in":900}""")
                        }
                        else -> error("Unexpected grant")
                    }
                }
                "/api/auth/oauth2/revoke" -> {
                    revoked = parseQueryString(request.body.toByteArray().decodeToString())["token"]
                    respond("{}")
                }
                "/api/v1/me" -> when (request.headers[HttpHeaders.Authorization]) {
                    "Bearer rotated" -> respond("""{"data":{"user":{"id":"fixture"},"scopes":["recordings:read"],
                        "storageUsed":0,"storageAllocation":100,"processing":{"mode":"manual"}}}""")
                    "Bearer approved" -> respond("""{"data":{"user":{"id":"$approvedUser"},
                        "scopes":["recordings:read","recordings:edit"],"storageUsed":0,"storageAllocation":100,
                        "processing":{"mode":"manual"}}}""")
                    else -> error("Unexpected access grant")
                }
                else -> error("Unexpected request")
            }
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val active = SessionManager(context, vault()) { http }
            val session = checkNotNull(active.restore())
            val destination = active.reviewPermissions(session)
            assertTrue("recordings:edit" in destination.getQueryParameter("scope").orEmpty())
            challenge = destination.getQueryParameter("code_challenge")
            val state = checkNotNull(destination.getQueryParameter("state"))
            // An upload can rotate the first grant while the consent screen is open.
            assertEquals(me, active.api(session.key).me())
            val pending = checkNotNull(vault().load())
            assertEquals("second", pending.credentials?.refreshToken)
            assertEquals(client, pending.client)
            assertEquals("upgrade", pending.reviewClient?.clientId)
            assertEquals(state, pending.pending?.state)

            val recreated = SessionManager(context, vault()) { http }
            val previous = checkNotNull(recreated.restore())
            val originalApi = recreated.api(previous.key)
            val uri = Uri.parse(callback).buildUpon().appendQueryParameter("state", state)
                .appendQueryParameter("code", "example").appendQueryParameter("iss", issuer).build()
            if (approvedUser == session.userId) {
                recreated.completeSignIn(uri)
                val upgraded = checkNotNull(recreated.account.value)
                assertEquals(previous.key, upgraded.key)
                assertTrue(upgraded !== previous)
                assertTrue("recordings:edit" in upgraded.scopes)
                val stale = runCatching { originalApi.me() }.exceptionOrNull()
                assertEquals("session_changed", (stale as ApiException).code)
                assertEquals("replacement", vault().load()?.credentials?.refreshToken)
                assertEquals("second", revoked)
                assertEquals("upgrade", vault().load()?.client?.clientId)
                assertEquals(upgraded.me, manager().restore()?.me)
            } else {
                val rejected = runCatching { recreated.completeSignIn(uri) }.exceptionOrNull()
                assertEquals("wrong_account", (rejected as ApiException).code)
                assertEquals("replacement", revoked)
                assertTrue(recreated.account.value === previous)
                assertEquals(me, originalApi.me())
                assertEquals("second", vault().load()?.credentials?.refreshToken)
                assertEquals(client, vault().load()?.client)
                assertEquals(me, manager().restore()?.me)
            }
            assertNull(vault().load()?.pending)
            assertNull(vault().load()?.reviewClient)
            val replay = runCatching { recreated.completeSignIn(uri) }.exceptionOrNull()
            assertEquals("login_expired", (replay as ApiException).code)
        }
    }

    @Test
    fun browserReturnAfterProcessDeathAndConcurrentRefresh() = runBlocking {
        val issuer = "$origin/api/auth"
        val endpoint = "$issuer/oauth2"
        val callback = "${context.packageName}://oauth/callback"
        var challenge: String? = null
        var grants = 0
        var revoked = false
        val engine = MockEngine { request ->
            assertEquals("callery.example.invalid", request.url.host)
            when (request.url.encodedPath) {
                "/.well-known/oauth-authorization-server/api/auth" -> respond(
                    """{"issuer":"$issuer","authorization_endpoint":"$endpoint/authorize",
                    "registration_endpoint":"$endpoint/register","token_endpoint":"$endpoint/token",
                    "code_challenge_methods_supported":["S256"]}"""
                )
                "/api/auth/oauth2/register" -> {
                    assertTrue(callback in request.body.toByteArray().decodeToString())
                    respond("""{"client_id":"synthetic"}""")
                }
                "/api/auth/oauth2/token" -> {
                    val fields = parseQueryString(request.body.toByteArray().decodeToString())
                    if (++grants == 1) {
                        assertEquals(challenge, digest(checkNotNull(fields["code_verifier"])))
                        assertEquals("example", fields["code"])
                    } else {
                        assertEquals("refresh-1", fields["refresh_token"])
                    }
                    val expiry = if (grants == 1) 10 else 900
                    respond("""{"access_token":"access-$grants","expires_in":$expiry,"refresh_token":"refresh-$grants"}""")
                }
                "/api/v1/me" -> {
                    assertEquals("Bearer access-$grants", request.headers[HttpHeaders.Authorization])
                    respond("""{"data":{"user":{"id":"fixture"},"scopes":["recordings:read"],
                        "storageUsed":0,"storageAllocation":100,"processing":{"mode":"manual"}}}""")
                }
                "/api/auth/oauth2/revoke" -> {
                    revoked = "token=refresh-2" in request.body.toByteArray().decodeToString()
                    respond("{}")
                }
                else -> error("Unexpected request")
            }
        }
        HttpClient(engine) { followRedirects = false }.use { http ->
            val destination = SessionManager(context, vault()) { http }.beginSignIn(origin)
            challenge = requireNotNull(destination.getQueryParameter("code_challenge"))
            val uri = Uri.parse(callback).buildUpon()
                .appendQueryParameter("state", destination.getQueryParameter("state"))
                .appendQueryParameter("code", "example").appendQueryParameter("iss", issuer).build()
            val intent = Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
                .setPackage(context.packageName)
            assertEquals("com.getcallery.mobile.MainActivity", intent.resolveActivity(context.packageManager)?.className)
            val afterReturn = SessionManager(context, vault()) { http }
            afterReturn.completeSignIn(uri)
            val session = requireNotNull(afterReturn.account.value)
            assertEquals("fixture", session.userId)
            val api = afterReturn.api(session.key)
            List(5) { async { api.me() } }.awaitAll()
            assertEquals(2, grants)
            assertEquals("refresh-2", vault().load()?.credentials?.refreshToken)
            afterReturn.signOut()
            assertTrue(revoked)
        }
    }

    @Test
    fun pendingRequestSurvivesRecreationAndWrongCallback() = runBlocking {
        val pending = PendingAuthorization.create()
        vault().save(SavedLogin(origin, client, pending))
        assertFalse(file.readBytes().decodeToString().contains(pending.verifier))
        val restored = manager()
        assertNull(restored.restore())
        val callback = Uri.parse("${context.packageName}://oauth/callback?code=sample&state=wrong&iss=$origin/api/auth")
        val failure = runCatching { restored.completeSignIn(callback) }.exceptionOrNull()
        assertEquals("invalid_callback", (failure as ApiException).code)
        val login = checkNotNull(vault().load())
        assertEquals(client, login.client)
        assertTrue(login.pending?.verifier == pending.verifier)
        assertTrue(login.pending?.state == pending.state)
    }

    @Test
    fun revokedSessionRestoresOnlyReconnectHint() = runBlocking {
        val credentials = Credentials(me, "synthetic-access", "synthetic-refresh", 1_800_000_000_000L)
        vault().save(SavedLogin(origin, client, credentials = credentials))
        assertFalse(file.readBytes().decodeToString().contains("synthetic-refresh"))
        val restored = manager()
        val session = checkNotNull(restored.restore())
        assertEquals(me, session.me)
        assertEquals(origin, session.origin)
        assertTrue(vault().load()?.credentials?.refreshToken == credentials.refreshToken)
        restored.invalidate(session)
        val again = manager()
        assertNull(again.restore())
        assertEquals(origin, again.reconnectOrigin.value)
        assertNull(vault().load()?.credentials)
    }

    @Test
    fun signOutClearsBothKeystoreAndDiskWithoutNetwork() = runBlocking {
        vault().save(SavedLogin(origin, credentials = Credentials(me, "synthetic-key")))
        val restored = manager()
        assertEquals(me, restored.restore()?.me)
        restored.signOut()
        assertNull(restored.account.value)
        assertNull(manager().restore())
        assertFalse(file.exists())
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        assertFalse(store.containsAlias(alias))
    }
}
