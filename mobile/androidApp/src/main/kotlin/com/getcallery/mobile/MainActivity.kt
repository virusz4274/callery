package com.getcallery.mobile

import android.app.Application
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.getcallery.mobile.api.ApiException
import com.getcallery.mobile.auth.SessionManager
import com.getcallery.mobile.ui.CalleryTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val model by viewModels<ConnectionModel>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (savedInstanceState == null) accept(intent)
        setContent {
            CalleryTheme {
                Surface(Modifier.fillMaxSize()) {
                    val reconnect by model.sessions.reconnectOrigin.collectAsStateWithLifecycle()
                    val user = model.active
                    when {
                        !model.ready -> Box(contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                        user == null -> Connect(reconnect, model.busy, model.error) { origin, token ->
                            model.login {
                                if (token == null) {
                                    val address = model.sessions.beginSignIn(origin)
                                    startActivity(Intent(Intent.ACTION_VIEW, address).addCategory(Intent.CATEGORY_BROWSABLE))
                                } else model.sessions.signInWithToken(origin, token)
                            }
                        }
                        else -> key(user) { AccountScreen(user) }
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        accept(intent)
    }

    private fun accept(intent: Intent) {
        if (intent.action == AlertWorker.OPEN_INBOX) model.openInbox()
        if (intent.action == Intent.ACTION_VIEW) {
            intent.data?.let(model::callback)
            intent.data = null
        }
    }
}

class ConnectionModel(app: Application) : AndroidViewModel(app) {
    val sessions = SessionManager.get(app)
    var ready by mutableStateOf(false)
        private set
    var busy by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    internal var active by mutableStateOf<AccountState?>(null)
        private set
    private var pendingInbox = false

    fun openInbox() {
        active?.navigate(Tab.Inbox, true) ?: run { pendingInbox = !ready }
    }

    init {
        viewModelScope.launch {
            try {
                sessions.restore()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                error = "Couldn’t unlock saved credentials. Sign in again."
            }
            sessions.account.collect { session ->
                active?.close()
                AlertWorker.reconcile(app, session)
                active = session?.let { AccountState(app, it, sessions) }
                if (pendingInbox) active?.navigate(Tab.Inbox, true)
                pendingInbox = false
                ready = true
            }
        }
    }

    override fun onCleared() { active?.close(detach = true) }

    fun callback(uri: Uri) = login { sessions.completeSignIn(uri) }

    fun login(block: suspend () -> Unit) {
        if (busy) return
        busy = true
        error = null
        viewModelScope.launch {
            try {
                block()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                error = when (failure) {
                    is IllegalArgumentException -> "Enter a valid HTTPS server address without a path."
                    is android.content.ActivityNotFoundException -> "Install a browser to sign in."
                    is ApiException -> when (failure.code) {
                        "missing_read_scope" -> "Choose a token with permission to read recordings."
                        "invalid_api_token" -> "Enter a Callery API token from this server."
                        "invalid_issuer" -> "This server did not confirm its sign-in address."
                        "login_expired" -> "This sign-in has expired. Please try again."
                        "wrong_account" -> "Choose the same Callery account to update permissions."
                        else -> "Sign-in failed. Check the server address and try again."
                    }
                    else -> "Couldn’t connect. Check the server address and your connection."
                }
                error?.let { active?.messages?.tryEmit(it) }
            } finally { busy = false }
        }
    }
}
