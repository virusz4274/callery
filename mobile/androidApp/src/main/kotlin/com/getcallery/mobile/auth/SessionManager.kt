package com.getcallery.mobile.auth

import android.content.Context
import android.net.Uri
import androidx.core.net.toUri
import com.getcallery.mobile.api.ApiException
import com.getcallery.mobile.api.CalleryApi
import com.getcallery.mobile.api.CalleryOAuth
import com.getcallery.mobile.api.Me
import com.getcallery.mobile.api.OAuthTokens
import com.getcallery.mobile.api.RegisteredClient
import com.getcallery.mobile.api.normalizeOrigin
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.plugins.HttpRequestRetry
import io.ktor.http.HttpMethod
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** Stable local partition key, fresh object identity on every successful login. */
class Session internal constructor(val origin: String, val me: Me) {
    val userId = me.user.id
    val key = digest("$origin\n$userId")
    val name = me.user.name
    val scopes = me.scopes.toSet()
}

/** One owner of rotating credentials for the UI and all WorkManager jobs in this process. */
class SessionManager internal constructor(
    context: Context,
    private val vault: CredentialVault,
    private val clientFactory: () -> HttpClient = ::androidClient,
) {
    private val redirect = "${context.packageName}://oauth/callback"
    private val http by lazy(clientFactory)
    private val current = MutableStateFlow<Session?>(null)
    private val reconnect = MutableStateFlow<String?>(null)
    val account = current.asStateFlow()
    val reconnectOrigin = reconnect.asStateFlow()

    private val mutex = Mutex()
    private var loaded = false
    private var saved: SavedLogin? = null

    private suspend fun <T> locked(block: suspend () -> T): T = withContext(Dispatchers.IO) {
        mutex.withLock {
            if (!loaded) {
                val login = vault.load()
                saved = login
                reconnect.value = login?.reconnectOrigin
                if (login?.credentials != null) current.value = Session(login.origin, login.credentials.me)
                loaded = true
            }
            block()
        }
    }

    /** No network request here. Discovery and pending files remain available offline. */
    suspend fun restore(): Session? = locked { current.value }

    suspend fun beginSignIn(origin: String): Uri = locked {
        check(current.value == null)
        val server = normalizeOrigin(origin)
        val oauth = CalleryOAuth(http, server)
        val client = saved?.takeIf { it.origin == server }?.client ?: oauth.registerClient(redirect)
        val request = PendingAuthorization.create()
        persist(SavedLogin(server, client, request, reconnectOrigin = reconnect.value))
        oauth.authorizationUrl(client.clientId, redirect, request.state, digest(request.verifier),
            client.usageSupported, client.permissions).toUri()
    }

    // Keep uploads and the existing grant usable until the same account approves the new scopes.
    suspend fun reviewPermissions(session: Session): Uri = locked {
        check(current.value === session)
        val login = checkNotNull(saved)
        val oauth = CalleryOAuth(http, session.origin)
        val client = oauth.registerClient(redirect)
        val request = PendingAuthorization.create()
        persist(SavedLogin(login.origin, login.client, request, login.credentials, reviewClient = client))
        oauth.authorizationUrl(client.clientId, redirect, request.state, digest(request.verifier),
            client.usageSupported, client.permissions).toUri()
    }

    suspend fun completeSignIn(uri: Uri) = locked {
        val login = saved
        val client = login?.reviewClient ?: login?.client
        if (login?.pending == null || client == null || (current.value != null) != (login.reviewClient != null)) {
            throw ApiException(400, "login_expired")
        }
        val code = login.pending.authorizationCode(uri.toString(), redirect, login.origin, System.currentTimeMillis())
        // Consume once, even if the result of the code exchange is lost.
        persist(SavedLogin(login.origin, login.client, credentials = login.credentials, reconnectOrigin = login.reconnectOrigin))
        val tokens = CalleryOAuth(http, login.origin).exchange(client.clientId, redirect, code, login.pending.verifier)
        val me = identify(login.origin, tokens.accessToken)
        if (login.reviewClient != null && me.user.id != current.value?.userId) {
            revoke(login.origin, client.clientId, tokens.refreshToken)
            throw ApiException(400, "wrong_account")
        }
        connect(login.origin, client, tokens.credentials(me))
        // Retire only the replaced OAuth refresh token, after the new grant is durable.
        if (login.reviewClient != null) revoke(login.origin, login.client?.clientId, login.credentials?.refreshToken)
    }

    suspend fun signInWithToken(origin: String, token: String) = locked {
        check(current.value == null)
        val server = normalizeOrigin(origin)
        val key = token.trim()
        if (!Regex("callery_[A-Za-z0-9_-]{43}").matches(key)) throw ApiException(400, "invalid_api_token")
        connect(server, null, Credentials(identify(server, key), key))
    }

    private suspend fun identify(origin: String, token: String): Me {
        val me = CalleryApi(http, origin) { token }.me()
        if (me.user.id.isBlank()) throw ApiException(502, "invalid_account")
        if ("recordings:read" !in me.scopes) throw ApiException(403, "missing_read_scope")
        return me
    }

    private fun connect(origin: String, client: RegisteredClient?, credentials: Credentials) {
        persist(SavedLogin(origin, client, credentials = credentials))
        current.value = Session(origin, credentials.me)
    }

    private fun persist(login: SavedLogin) {
        vault.save(login)
        saved = login
        reconnect.value = login.reconnectOrigin
    }

    fun api(key: String): CalleryApi {
        val session = current.value?.takeIf { it.key == key } ?: throw ApiException(401, "session_changed")
        // A stale worker may never borrow the credentials of a later sign-in.
        return CalleryApi(http, session.origin) { bearer(session) }
    }

    private suspend fun bearer(session: Session): String = locked {
        if (current.value !== session) throw ApiException(401, "session_changed")
        val login = checkNotNull(saved)
        val auth = checkNotNull(login.credentials)
        if (login.client == null || (auth.expiresAt ?: 0L) > System.currentTimeMillis() + 60_000L) {
            return@locked auth.token
        }
        // Callery rotates the refresh token with no reuse grace. Serialize refresh and
        // its durable write so cancellation of a screen cannot discard a rotated token.
        withContext(NonCancellable) {
            val next = try {
                val refresh = auth.refreshToken ?: throw ApiException(401, "refresh_unavailable")
                CalleryOAuth(http, login.origin).refresh(login.client.clientId, refresh)
            } catch (failure: ApiException) {
                if (failure.status !in setOf(400, 401, 403)) throw failure
                requireReconnect(login)
                throw ApiException(401, "reconnect_required")
            }
            persist(SavedLogin(login.origin, login.client, login.pending, next.credentials(auth.me), reviewClient = login.reviewClient))
            next.accessToken
        }
    }

    private fun OAuthTokens.credentials(me: Me) = Credentials(
        me, accessToken, refreshToken, System.currentTimeMillis() + expiresIn * 1000L,
    )

    suspend fun invalidate(session: Session) = locked {
        if (current.value === session) requireReconnect(checkNotNull(saved))
    }

    suspend fun invalidate(key: String) {
        current.value?.takeIf { it.key == key }?.let { invalidate(it) }
    }

    private fun requireReconnect(login: SavedLogin) {
        persist(SavedLogin(login.origin, login.client, reconnectOrigin = login.origin))
        current.value = null
    }

    suspend fun signOut() {
        val login = locked {
            val previous = saved
            vault.clear()
            saved = null
            reconnect.value = null
            current.value = null
            previous
        } ?: return
        revoke(login.origin, login.client?.clientId, login.credentials?.refreshToken)
    }

    private suspend fun revoke(origin: String, clientId: String?, refresh: String?) {
        if (clientId == null || refresh == null) return
        // Local sign-out works offline. Users can also revoke the grant from Callery.
        try {
            withTimeoutOrNull(5_000L) { CalleryOAuth(http, origin).revoke(clientId, refresh) }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // The server might be offline. Never retain credentials to retry revocation.
        }
    }

    companion object {
        @Volatile private var instance: SessionManager? = null

        fun get(context: Context): SessionManager = instance ?: synchronized(this) {
            instance ?: SessionManager(context.applicationContext, CredentialVault(context.applicationContext))
                .also { instance = it }
        }
    }
}

private fun androidClient() = HttpClient(OkHttp) {
    followRedirects = false
    // A pooled connection may be closed by a reverse proxy between reads.
    // Never replay a rotating token, transcription request or upload here.
    install(HttpRequestRetry) {
        retryOnExceptionIf(maxRetries = 1) { request, cause ->
            request.method == HttpMethod.Get && cause is IOException
        }
        retryIf(maxRetries = 1) { _, _ -> false }
        delayMillis { 250L }
    }
    engine {
        config {
            followRedirects(false)
            followSslRedirects(false)
            retryOnConnectionFailure(false)
        }
    }
}
