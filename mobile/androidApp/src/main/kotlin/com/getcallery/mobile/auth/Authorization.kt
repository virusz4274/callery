package com.getcallery.mobile.auth

import com.getcallery.mobile.api.ApiException
import java.net.URI
import java.net.URLDecoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import kotlinx.serialization.Serializable

private val random = SecureRandom()
private val base64Url = Base64.getUrlEncoder().withoutPadding()

internal fun digest(text: String): String =
    base64Url.encodeToString(MessageDigest.getInstance("SHA-256").digest(text.toByteArray()))

private fun nonce(): String = base64Url.encodeToString(ByteArray(32).also(random::nextBytes))

/** The verifier survives a process restart while the browser is in front. */
@Serializable
internal class PendingAuthorization(
    val state: String,
    val verifier: String,
    val startedAt: Long,
) {
    companion object {
        fun create() = PendingAuthorization(nonce(), nonce(), System.currentTimeMillis())
    }

    fun authorizationCode(callback: String, redirect: String, origin: String, now: Long): String {
        fun invalid(): Nothing = throw ApiException(400, "invalid_callback")
        if (callback.length > 16_384 || callback.substringBefore('?') != redirect) invalid()
        if (now - startedAt !in 0L..600_000L) throw ApiException(400, "login_expired")

        // Decode names too, so an encoded duplicate cannot override a checked value.
        val query = try {
            val uri = URI(callback)
            if (uri.rawFragment != null) invalid()
            fun decode(value: String) = URLDecoder.decode(value, "UTF-8")
            uri.rawQuery.orEmpty().split('&').groupBy(
                keySelector = { decode(it.substringBefore('=')) },
                valueTransform = { decode(it.substringAfter('=', "")) },
            )
        } catch (_: java.net.URISyntaxException) {
            invalid()
        } catch (_: IllegalArgumentException) {
            invalid()
        }
        if (query["state"]?.singleOrNull() != state || query["iss"]?.singleOrNull() != "$origin/api/auth") invalid()
        if ("error" in query) throw ApiException(400, "authorization_denied")
        return query["code"]?.singleOrNull()?.takeIf { it.isNotBlank() } ?: invalid()
    }
}
