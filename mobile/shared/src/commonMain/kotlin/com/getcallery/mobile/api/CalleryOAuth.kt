package com.getcallery.mobile.api

import io.ktor.client.HttpClient
import io.ktor.client.request.forms.submitForm
import io.ktor.client.request.get
import io.ktor.client.request.post
import io.ktor.http.Parameters
import io.ktor.http.URLBuilder
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.add

val MOBILE_SCOPES = listOf(
    "recordings:read", "recordings:upload", "recordings:download", "recordings:transcribe", "offline_access",
)

@Serializable
data class RegisteredClient(
    val clientId: String, val usageSupported: Boolean = false, val permissions: List<String> = emptyList(),
)

private val personalScopes = listOf(
    "recordings:edit", "recordings:delete", "recordings:share", "contacts:read", "contacts:sync",
    "account:settings", "notifications:manage", "archive:export",
)

/** Each installation registers as a public native client. No client secret is stored in the app. */
class CalleryOAuth(private val client: HttpClient, origin: String) {
    private val server = normalizeOrigin(origin)
    private val issuer = "$server/api/auth"
    private val endpoint = "$issuer/oauth2"
    private val resource = "$server/api/v1"
    private fun scope(usageSupported: Boolean, permissions: List<String>) =
        (MOBILE_SCOPES + personalScopes.filter { it in permissions }).joinToString(" ") +
            if (usageSupported) " account:usage" else ""

    init {
        client.requireNoRedirects()
    }

    suspend fun registerClient(redirectUri: String): RegisteredClient {
        // Verify discovery against this instance before giving the browser a destination.
        val discovery = client.get("$server/.well-known/oauth-authorization-server/api/auth").readJson<Discovery>()
        if (discovery.issuer != issuer || discovery.authorize != "$endpoint/authorize" ||
            discovery.token != "$endpoint/token" || discovery.register != "$endpoint/register" ||
            "S256" !in discovery.challengeMethods
        ) throw ApiException(400, "invalid_issuer")
        val usageSupported = "account:usage" in discovery.scopes
        val permissions = personalScopes.filter { it in discovery.scopes }
        val registration = client.post("$endpoint/register") {
            jsonBody(buildJsonObject {
                put("client_name", "Callery for Android")
                put("application_type", "native")
                put("token_endpoint_auth_method", "none")
                putJsonArray("redirect_uris") { add(redirectUri) }
                putJsonArray("grant_types") { add("authorization_code"); add("refresh_token") }
                putJsonArray("response_types") { add("code") }
                put("scope", scope(usageSupported, permissions))
            })
        }.readJson<Registration>()
        if (registration.clientId.isBlank()) throw ApiException(502, "invalid_client")
        return RegisteredClient(registration.clientId, usageSupported, permissions)
    }

    fun authorizationUrl(
        clientId: String,
        redirectUri: String,
        state: String,
        challenge: String,
        usageSupported: Boolean = false,
        permissions: List<String> = emptyList(),
    ): String {
        require(clientId.isNotBlank() && redirectUri.isNotBlank() && state.isNotBlank() && challenge.isNotBlank())
        return URLBuilder("$endpoint/authorize").apply {
            parameters.apply {
                append("client_id", clientId)
                append("redirect_uri", redirectUri)
                append("response_type", "code")
                append("scope", scope(usageSupported, permissions))
                append("resource", resource)
                append("state", state)
                append("code_challenge", challenge)
                append("code_challenge_method", "S256")
                append("prompt", "consent")
            }
        }.buildString()
    }

    suspend fun exchange(clientId: String, redirectUri: String, code: String, verifier: String): OAuthTokens =
        token(Parameters.build {
            append("grant_type", "authorization_code")
            append("client_id", clientId)
            append("resource", resource)
            append("redirect_uri", redirectUri)
            append("code", code)
            append("code_verifier", verifier)
        })

    suspend fun refresh(clientId: String, refreshToken: String): OAuthTokens =
        token(Parameters.build {
            append("grant_type", "refresh_token")
            append("client_id", clientId)
            append("resource", resource)
            append("refresh_token", refreshToken)
        })

    private suspend fun token(form: Parameters): OAuthTokens {
        val tokens = client.submitForm("$endpoint/token", form).readJson<OAuthTokens>()
        if (tokens.accessToken.isBlank() || tokens.expiresIn <= 0) throw ApiException(502, "invalid_token_response")
        return tokens
    }

    suspend fun revoke(clientId: String, refreshToken: String) {
        client.submitForm("$endpoint/revoke", Parameters.build {
            append("client_id", clientId)
            append("token", refreshToken)
            append("token_type_hint", "refresh_token")
        }).requireSuccess()
    }

    @Serializable
    private class Registration(@SerialName("client_id") val clientId: String)

    @Serializable
    private class Discovery(
        val issuer: String,
        @SerialName("authorization_endpoint") val authorize: String,
        @SerialName("token_endpoint") val token: String,
        @SerialName("registration_endpoint") val register: String,
        @SerialName("code_challenge_methods_supported") val challengeMethods: List<String>,
        @SerialName("scopes_supported") val scopes: List<String> = emptyList(),
    )
}
