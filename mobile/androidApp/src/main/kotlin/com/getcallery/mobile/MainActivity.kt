package com.getcallery.mobile

import android.app.Application
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts.CreateDocument
import androidx.activity.result.contract.ActivityResultContracts.StartActivityForResult
import androidx.activity.viewModels
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.getcallery.mobile.api.ApiException
import com.getcallery.mobile.api.TranscriptSegment
import com.getcallery.mobile.api.passages
import com.getcallery.mobile.auth.SessionManager
import com.getcallery.mobile.ui.CalleryTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : ComponentActivity() {
    private val model by viewModels<ConnectionModel>()
    private val recordingPicker = registerForActivityResult(StartActivityForResult()) { result ->
        model.recordingPickerResult(result.data?.data?.takeIf { result.resultCode == RESULT_OK })
    }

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
                        else -> key(user) {
                            AccountScreen(user, model.savingRecording) { request ->
                                if (model.beginRecordingSave(user, request)) {
                                    try {
                                        recordingPicker.launch(CreateDocument(request.mimeType).createIntent(this, request.name))
                                    } catch (_: ActivityNotFoundException) {
                                        model.recordingPickerResult(null)
                                        user.messages.tryEmit("Install a file manager to save this recording.")
                                    }
                                }
                            }
                        }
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

class ConnectionModel(app: Application, private val savedState: SavedStateHandle) : AndroidViewModel(app) {
    val sessions = SessionManager.get(app)
    var ready by mutableStateOf(false)
        private set
    var busy by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    internal var active by mutableStateOf<AccountState?>(null)
        private set
    internal var savingRecording by mutableStateOf(savedState.contains(RECORDING_SAVE))
        private set
    private var pendingInbox = false
    private var transcriptToSave: List<TranscriptSegment>? = null
    private var saveDestination: Uri? = null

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
                deliverRecordingSave()
            }
        }
    }

    override fun onCleared() { active?.close(detach = true) }

    fun callback(uri: Uri) = login { sessions.completeSignIn(uri) }

    internal fun beginRecordingSave(account: AccountState, request: RecordingFileRequest): Boolean {
        if (active !== account || account.signingOut || savingRecording) return false
        // The picker can outlive this process. Keep only the account and selection in saved state.
        savedState[RECORDING_SAVE] = Bundle().apply {
            putString("account", account.session.key)
            putString("recording", request.recording.id)
            putBoolean("transcript", request.transcript != null)
            putBoolean("latin", request.transliterated)
            putString("revision", request.recording.transcriptRevision)
            putInt("version", request.recording.transcriptVersion)
        }
        transcriptToSave = request.transcript
        savingRecording = true
        return true
    }

    internal fun recordingPickerResult(destination: Uri?) {
        if (destination == null) {
            savedState.remove<Bundle>(RECORDING_SAVE)
            transcriptToSave = null
            savingRecording = false
        } else {
            saveDestination = destination
            deliverRecordingSave()
        }
    }

    private fun deliverRecordingSave() {
        if (!ready) return
        val destination = saveDestination ?: return
        saveDestination = null
        val selection = savedState.remove<Bundle>(RECORDING_SAVE)
        val transcript = transcriptToSave
        transcriptToSave = null
        val account = active
        val id = selection?.getString("recording")
        if (selection == null || id == null || account == null || account.signingOut ||
            selection.getString("account") != account.session.key) {
            val message = "Open the recording and choose a save location again."
            if (account == null) error = message else account.messages.tryEmit(message)
            savingRecording = false
            return
        }
        val app = getApplication<Application>()
        account.run {
            try {
                if (selection.getBoolean("transcript")) {
                    val content = transcript ?: account.api.recording(id).let { current ->
                        if (current.transcriptRevision != selection.getString("revision") ||
                            current.transcriptVersion != selection.getInt("version")) {
                            account.messages.tryEmit("The transcript changed. Open the recording and save it again.")
                            return@run
                        }
                        current.passages(selection.getBoolean("latin"))
                    }
                    withContext(Dispatchers.IO) {
                        require(content.isNotEmpty())
                        checkNotNull(app.contentResolver.openOutputStream(destination, "wt")).bufferedWriter().use {
                            it.write(plainText(content))
                        }
                    }
                    account.messages.tryEmit("Transcript saved.")
                } else {
                    saveDownload(app, account.api.download(id).url, destination)
                    account.messages.tryEmit("Audio saved.")
                }
            } finally { savingRecording = false }
        }
    }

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
                    is ActivityNotFoundException -> "Install a browser to sign in."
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

    private companion object {
        const val RECORDING_SAVE = "recordingSave"
    }
}
