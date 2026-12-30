package com.getcallery.mobile.api

import io.ktor.client.HttpClient
import io.ktor.client.plugins.HttpRedirect
import io.ktor.client.plugins.pluginOrNull
import io.ktor.client.request.HttpRequestBuilder
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.Url
import io.ktor.http.contentType
import io.ktor.http.isSuccess
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

internal val json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    coerceInputValues = true
}

private val originPattern = Regex("""https://([a-z0-9.-]+|\[[0-9a-f:]+])(?::([0-9]{1,5}))?/?""")

/** An instance is one HTTPS authority. Never treat an API path, userinfo or a query as an origin. */
fun normalizeOrigin(value: String): String {
    val match = requireNotNull(originPattern.matchEntire(value.trim().lowercase())) {
        "Enter an HTTPS server address without a path."
    }
    val host = match.groupValues[1]
    require(host.startsWith('[') || host.split('.').all {
        it.length in 1..63 && !it.startsWith('-') && !it.endsWith('-')
    }) { "Invalid server address." }
    val port = match.groupValues[2].toIntOrNull() ?: 443
    require(port in 1..65535) { "Invalid server port." }
    return "https://$host" + if (port == 443) "" else ":$port"
}

/** Presigned URLs are intentionally opaque. Validate the authority without rewriting the signature. */
internal fun checkStorageUrl(value: String) {
    val authority = value.substringBefore('?').removePrefix("https://").substringBefore('/')
    if (!value.startsWith("https://") || value.any { it <= ' ' || it == '#' || it == '\\' } ||
        runCatching { normalizeOrigin("https://$authority"); Url(value) }.isFailure
    ) throw ApiException(502, "invalid_storage_url")
}

internal fun HttpClient.requireNoRedirects() {
    require(pluginOrNull(HttpRedirect) == null) { "Disable HTTP redirects for the Callery client." }
}

internal inline fun <reified T> HttpRequestBuilder.jsonBody(value: T) {
    contentType(ContentType.Application.Json)
    setBody(json.encodeToString(value))
}

internal suspend fun HttpResponse.requireSuccess() {
    if (status.isSuccess()) return
    // OAuth uses a string error, v1 uses an object. Proxies can return arbitrary HTML.
    val body = bodyAsText()
    val error = runCatching { (json.parseToJsonElement(body) as? JsonObject)?.get("error") }.getOrNull()
    val code = when (error) {
        is JsonPrimitive -> error.content
        is JsonObject -> (error["code"] as? JsonPrimitive)?.content
        else -> null
    }?.takeIf { it.matches(Regex("[a-z0-9_]{1,80}")) } ?: "http_error"
    throw ApiException(status.value, code, headers[HttpHeaders.RetryAfter]?.toLongOrNull())
}

internal suspend inline fun <reified T> HttpResponse.readJson(): T {
    requireSuccess()
    return try {
        json.decodeFromString<T>(bodyAsText())
    } catch (_: SerializationException) {
        throw ApiException(502, "invalid_response")
    }
}
