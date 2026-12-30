package com.getcallery.mobile

import android.content.Context
import androidx.compose.runtime.*
import com.getcallery.mobile.api.*
import com.getcallery.mobile.auth.Session
import com.getcallery.mobile.auth.SessionManager
import com.getcallery.mobile.sync.BackupManager
import com.getcallery.mobile.sync.BackupStatus
import com.getcallery.mobile.ui.LibraryQuery
import com.getcallery.mobile.ui.SavedView
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.serialization.json.Json

internal fun dateLabel(iso: String): String = try {
    val time = Instant.parse(iso).atZone(ZoneId.systemDefault())
    DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT).format(time)
} catch (_: java.time.DateTimeException) { iso.take(16) }

internal fun shortDate(iso: String): String = try {
    val time = Instant.parse(iso).atZone(ZoneId.systemDefault())
    DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT).format(time)
} catch (_: java.time.DateTimeException) { iso.take(16) }

internal enum class Tab(val label: String) {
    Home("Home"), Library("Recordings"), Contacts("Contacts"), Transcription("Transcribe"), Settings("Settings"),
    Backup("Backup"), Files("Files"), Inbox("Notifications"), Export("Export data"), Profile("Profile"),
    Processing("Transcription settings"), Retention("Retention"), Alerts("Notifications & email"), Plan("Plan & usage")
}

/** Lives across rotation. A new grant gets its own scope, even for the same person. */
internal class AccountState(
    context: Context, val session: Session, private val sessions: SessionManager,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val api = sessions.api(session.key)
    val backup = BackupManager(context, session.key)
    val player = Playback(context, api, backup, ::report)
    val status = backup.status.stateIn(scope, SharingStarted.Eagerly, BackupStatus())
    val messages = MutableSharedFlow<String>(extraBufferCapacity = 4)
    var tab by mutableStateOf(Tab.Home)
    var providers by mutableStateOf(emptyList<Provider>())
    var unread by mutableIntStateOf(0)
    var dashboard by mutableStateOf<Dashboard?>(null)
    var recent by mutableStateOf<RecordingPage?>(null)
    var views by mutableStateOf(emptyList<SavedView>())
    var contact by mutableStateOf<DirectoryContact?>(null)
    var folderPath by mutableStateOf(emptyList<FileNode>())
    var bookmark by mutableStateOf<Pair<Recording, Long>?>(null)
    private val parents = mutableListOf<Tab>()
    var selected by mutableStateOf<Recording?>(null)
    var me by mutableStateOf(session.me)
        private set
    var query by mutableStateOf(LibraryQuery())
        private set
    var results by mutableStateOf<RecordingPage?>(null)
        private set
    var loading by mutableStateOf(false)
        private set
    var libraryError by mutableStateOf<String?>(null)
        private set
    var accountError by mutableStateOf(false)
        private set
    var refreshing by mutableStateOf(false)
        private set
    var signingOut by mutableStateOf(false)
        private set
    private var listing: Job? = null
    private val json = Json { ignoreUnknownKeys = true }

    init {
        scope.launch {
            backup.cached("views")?.let {
                try { views = json.decodeFromString<List<SavedView>>(it) }
                catch (_: IllegalArgumentException) { /* Ignore an obsolete cache. */ }
            }
        }
        scope.launch {
            status.map { it.uploaded }.distinctUntilChanged().drop(1).collect {
                if (query == LibraryQuery()) load() else refreshRecent()
                refreshAccount()
            }
        }
    }

    fun saveViews(list: List<SavedView>) {
        views = list.take(10)
        run { backup.cache("views", json.encodeToString(views)) }
    }

    fun navigate(to: Tab, child: Boolean = false) {
        if (child && to != tab) parents.add(tab) else parents.clear()
        if (to != Tab.Contacts && !child) contact = null
        if (to != Tab.Files) folderPath = emptyList()
        selected = null
        tab = to
    }

    fun back() {
        when {
            selected != null -> selected = null
            tab == Tab.Files && folderPath.isNotEmpty() -> folderPath = folderPath.dropLast(1)
            tab == Tab.Contacts && contact != null -> contact = null
            parents.isNotEmpty() -> tab = parents.removeAt(parents.lastIndex)
            tab == Tab.Library && query != LibraryQuery() -> filter(LibraryQuery())
            else -> navigate(Tab.Home)
        }
    }

    private fun optional(block: suspend () -> Unit) {
        scope.launch {
            try { block() } catch (e: CancellationException) { throw e }
            catch (_: Exception) { /* Optional home data may be unavailable offline or on older servers. */ }
        }
    }

    fun refreshBookmark() = optional {
        val id = backup.cached("lastPlayed") ?: return@optional
        val ms = backup.cached("position.$id")?.toLongOrNull() ?: 0L
        bookmark = if (ms > 0) (recent?.recordings?.find { it.id == id } ?: api.recording(id)) to ms else null
    }

    fun refreshRecent() = optional {
        val page = LibraryQuery().fetch(api)
        recent = page
        backup.cache("recent", json.encodeToString(page))
    }

    fun reviewPermissions(context: Context) = run {
        val uri = sessions.reviewPermissions(session)
        context.startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, uri))
    }

    fun resume() {
        refreshAccount()
        optional { providers = api.providers() }
        if ("notifications:manage" in me.scopes) optional { unread = api.inbox().unreadCount }
        if (results == null || query == LibraryQuery() && results?.page == 1) load() else refreshRecent()
        if ("recordings:upload" in me.scopes) run { backup.onOpen() }
    }

    fun refreshAccount() {
        if (refreshing) return
        optional { dashboard = api.dashboard() }
        refreshing = true
        run {
            try {
                me = api.me()
                accountError = false
            } catch (e: ApiException) {
                accountError = true
                if (e.status == 401) throw e
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                accountError = true
            } finally { refreshing = false }
        }
    }

    fun filter(next: LibraryQuery) {
        if (next == query) return
        query = next
        results = null
        load(refreshHome = false)
    }

    fun load(more: Boolean = false, refreshHome: Boolean = true) {
        listing?.cancel()
        val request = query
        libraryError = null
        loading = true
        listing = scope.launch {
            try {
                val home = request == LibraryQuery() && !more
                if (home && results == null) {
                    backup.cached("recent")?.let {
                        try { results = json.decodeFromString<RecordingPage>(it); recent = results }
                        catch (_: IllegalArgumentException) { /* Replace an obsolete cache below. */ }
                    }
                }
                val next = request.fetch(api, if (more) results else null)
                ensureActive()
                results = next
                if (home) {
                    recent = next
                    backup.cache("recent", json.encodeToString(next))
                } else if (!more && refreshHome) refreshRecent()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                ensureActive()
                libraryError = when {
                    e is ApiException && e.status == 401 -> { report(e); "Reconnect to continue." }
                    e is ApiException && e.status == 409 -> "Results changed. Refresh the search."
                    e is ApiException -> "Unable to load recordings. Check access and try again."
                    results == null -> "Can’t reach Callery. Check your connection."
                    else -> "Showing saved results. Check your connection to refresh."
                }
            } finally { if (isActive) loading = false }
        }
    }

    fun play(recording: Recording, startMs: Long? = null) {
        val local = status.value.files.firstOrNull { it.recordingId == recording.id }
        if (local == null && "recordings:download" !in me.scopes) {
            messages.tryEmit("Playback requires permission to download recordings.")
        } else player.play(recording, local?.uri, startMs)
    }

    fun report(error: Throwable) {
        when {
            error is CancellationException -> throw error
            error is ApiException && error.code == "sync_unavailable" -> messages.tryEmit("Google sync is unavailable. Check the connection and try again.")
            error is ApiException && error.code == "export_unavailable" -> messages.tryEmit("Check the current export and the 24-hour limit before trying again.")
            error is ApiException && error.code == "policy_conflict" -> messages.tryEmit("Check your organization’s policy and available providers.")
            error is ApiException && error.status == 400 -> messages.tryEmit("Check the values and try again.")
            error is ApiException && error.status == 401 -> scope.launch { sessions.invalidate(session) }
            error is ApiException && error.status == 403 -> messages.tryEmit("Your account doesn’t have access to this action.")
            error is ApiException && error.status == 404 -> messages.tryEmit("This item is unavailable on this server.")
            error is ApiException && error.status == 429 -> messages.tryEmit("Too many requests. Wait a moment and try again.")
            else -> messages.tryEmit("Couldn’t complete that action. Check access and your connection.")
        }
    }

    fun run(block: suspend () -> Unit) {
        scope.launch {
            try { block() } catch (failure: Exception) { report(failure) }
        }
    }

    fun signOut() {
        if (signingOut) return
        signingOut = true
        run {
            try {
                player.stop()
                withContext(NonCancellable) {
                    backup.clear()
                    sessions.signOut()
                }
            } finally { signingOut = false }
        }
    }

    fun close(detach: Boolean = false) {
        if (detach) player.detach() else player.close()
        scope.cancel()
    }
}
