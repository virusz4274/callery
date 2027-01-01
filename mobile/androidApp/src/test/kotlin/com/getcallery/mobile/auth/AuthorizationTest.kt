package com.getcallery.mobile.auth

import com.getcallery.mobile.api.ApiException
import com.getcallery.mobile.api.Me
import com.getcallery.mobile.api.Processing
import com.getcallery.mobile.api.User
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

class AuthorizationTest {
    private val redirect = "com.getcallery.mobile.debug://oauth/callback"
    private val origin = "https://callery.example.test"
    private val pending = PendingAuthorization.create()
    private val callback = "$redirect?code=sample%2Bvalue&state=${pending.state}&iss=https%3A%2F%2Fcallery.example.test%2Fapi%2Fauth"

    @Test
    fun pendingLoginSurvivesProcessRecreation() {
        val restored = Json.decodeFromString<PendingAuthorization>(Json.encodeToString(pending))
        assertEquals("sample+value", restored.authorizationCode(callback, redirect, origin, pending.startedAt + 1))
        assertEquals(pending.verifier, restored.verifier)
        assertTrue(restored.verifier.matches(Regex("[a-zA-Z0-9_-]{43}")))
        assertNotEquals(restored.state, restored.verifier)
        assertNotEquals(restored.state, PendingAuthorization.create().state)
    }

    @Test
    fun rejectsWrongOriginStateCallbackAndDuplicateParameters() {
        listOf(
            callback.replace(".debug:", ":"),
            callback.replace("/callback", "/callback/extra"),
            callback.replace("://oauth/", "://other/"),
            callback.replace("callery.example.test", "other.example.test"),
            callback.substringBefore("&iss"),
            callback.replace(pending.state, "wrong"),
            callback.replace("code=", "unused="),
            "$callback&%63ode=other",
            "$callback&state=${pending.state}",
            "$callback&iss=other",
            "$callback#error",
            "$callback&error=access_denied",
        ).forEach { invalid ->
            assertFailsWith<ApiException> { pending.authorizationCode(invalid, redirect, origin, pending.startedAt) }
        }
    }

    @Test
    fun expiresRequestsAndRejectsCallbacksAgainstAnotherSignIn() {
        assertFailsWith<ApiException> { pending.authorizationCode(callback, redirect, origin, pending.startedAt + 600_001) }
        val next = PendingAuthorization.create()
        assertFailsWith<ApiException> { next.authorizationCode(callback, redirect, origin, next.startedAt) }
    }

    @Test
    fun sessionSeparatesServerAndAccountWhilePreservingIdentityAcrossReconnection() {
        val me = Me(User("fixture"), listOf("recordings:read"), 0.0, 100.0, Processing("manual"))
        val first = Session(origin, me)
        val renewed = Session(origin, me.copy(user = me.user.copy(name = "Changed")))
        assertEquals(first.key, renewed.key)
        assertNotEquals(first, renewed)
        assertNotEquals(first.key, Session("https://second.example.test", me).key)
        assertNotEquals(first.key, Session(origin, me.copy(user = User("other"))).key)
    }
}
