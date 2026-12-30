package com.getcallery.mobile

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.request.prepareGet
import io.ktor.client.statement.bodyAsChannel
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentLength
import io.ktor.utils.io.readAvailable
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

// A separate storage client never sees account headers, cookies or API tokens.
private val storage by lazy {
    HttpClient(OkHttp) {
        followRedirects = false
        engine {
            config {
                followRedirects(false)
                followSslRedirects(false)
                retryOnConnectionFailure(false)
            }
        }
    }
}

/** Both API callers validate the signed URL. Stream directly into the document the user chose. */
internal suspend fun saveDownload(context: Context, url: String, destination: Uri) = withContext(Dispatchers.IO) {
    require(destination.scheme == ContentResolver.SCHEME_CONTENT && url.startsWith("https://"))
    storage.prepareGet(url).execute { response ->
        check(response.status == HttpStatusCode.OK)
        val channel = response.bodyAsChannel()
        val expected = response.contentLength()
        val buffer = ByteArray(64 * 1024)
        var saved = 0L
        checkNotNull(context.contentResolver.openOutputStream(destination, "wt")).use { output ->
            while (true) {
                ensureActive()
                val count = channel.readAvailable(buffer)
                if (count < 0) break
                output.write(buffer, 0, count)
                saved += count
            }
            check(saved > 0 && (expected == null || expected == saved))
        }
    }
}
