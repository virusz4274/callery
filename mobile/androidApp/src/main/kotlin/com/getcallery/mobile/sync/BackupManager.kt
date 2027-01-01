package com.getcallery.mobile.sync

import android.content.Context
import android.net.Uri
import androidx.core.net.toUri
import androidx.room.Room
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import com.getcallery.mobile.api.ApiException
import com.getcallery.mobile.auth.SessionManager
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** One worker process, one uploader. All UI and worker writes to the queue share the same lock. */
class BackupManager(context: Context, val account: String) {
    private val app = context.applicationContext
    private val dao = database(app).backup()
    private val documents = RecordingDocuments(app.contentResolver)
    private val jobs = BackupJobs(app, account)
    private val sessions = SessionManager.get(app)
    private val attached = sessions.account.value?.takeIf { it.key == account }
    @Volatile private var cleared = false

    val status: Flow<BackupStatus> = combine(
        dao.observeSettings(account), dao.observeEntries(account), scanning,
    ) { settings, entries, scanningAccount -> backupStatus(settings, entries, scanningAccount == account) }

    suspend fun cached(key: String): String? = dao.cached(account, key)

    internal suspend fun playbackEntry(uri: String): QueueEntry? = dao.get(account, uri)

    suspend fun cache(key: String, value: String) = state.withLock {
        if (active()) dao.cache(CachedValue(account, key, value, System.currentTimeMillis()))
    }

    private fun active() = !cleared && attached != null && sessions.account.value === attached

    // Called under the shared state mutex, after the database change or rollback.
    private suspend fun releaseUnused(uris: List<String>) {
        if (uris.isEmpty()) return
        withContext(NonCancellable) {
            val retained = dao.retainedPermissions().toSet()
            uris.distinct().filterNot { it in retained }.forEach(documents::release)
        }
    }

    private suspend fun settings() = dao.settings(account) ?: BackupSettings(account)

    private suspend fun <T> editing(block: suspend () -> T): T = withContext(Dispatchers.IO) {
        state.withLock {
            check(active()) { "Reconnect to your account." }
            block()
        }
    }

    suspend fun selectFolder(uri: Uri, unmetered: Boolean) = editing {
        val old = settings()
        val tree = uri.toString()
        scanning.value = account
        try {
            val label = documents.folderName(uri)
            val next = old.copy(tree = tree, folder = label, paused = false, unmetered = unmetered, error = null)
            // A provider error or a partial cursor must never become an empty baseline.
            val now = System.currentTimeMillis()
            val inventory = if (old.tree == tree) emptyList() else documents.inventory(uri).map {
                it.entry(account, tree, now, "Baseline")
            }
            currentCoroutineContext().ensureActive()
            check(active())
            documents.makeRoom(listOf(uri), dao.protectedPermissions().toSet())
            documents.retain(uri)
            if (old.tree == tree) {
                dao.save(next)
            } else {
                dao.select(next.copy(lastScan = now), inventory)
                releaseUnused(listOfNotNull(old.tree))
            }
        } catch (e: CancellationException) {
            if (tree != old.tree) releaseUnused(listOf(tree))
            throw e
        } catch (e: BackupPermissionLimit) {
            throw e
        } catch (_: Exception) {
            if (tree != old.tree) releaseUnused(listOf(tree))
            throw IllegalArgumentException("Cannot read this folder. Choose an accessible recordings folder.")
        } finally {
            scanning.value = null
        }
        jobs.cancelTransfers()
        jobs.schedule()
    }

    suspend fun addFiles(files: List<Uri>, importId: String?) = editing {
        require((importId == null || importId.isNotBlank()) && files.isNotEmpty())
        val known = dao.activeFiles(account).mapTo(mutableSetOf()) { documentKey(it.toUri()) }
        val acquired = mutableListOf<String>()
        try {
            val now = System.currentTimeMillis()
            val selection = files.distinct()
            val entries = selection.map { uri ->
                require(known.add(documentKey(uri))) { "File already in backup" }
                val file = documents.inspect(uri)
                require(file.size > 0)
                file.entry(account, null, now, "Queued").copy(bulkImportId = importId)
            }
            documents.makeRoom(selection, dao.protectedPermissions().toSet(), reserveFolderSlot = true)
            for (uri in selection) {
                documents.retain(uri)
                acquired += uri.toString()
            }
            dao.save(settings())
            dao.save(entries)
        } catch (failure: Exception) {
            releaseUnused(acquired)
            throw failure
        }
        if (!settings().paused) jobs.schedule()
    }

    suspend fun onOpen() {
        if (!active()) return
        val policy = dao.settings(account) ?: return
        if (policy.paused) return
        if (policy.tree != null) jobs.schedule() else scheduleTransfers(policy)
    }

    suspend fun syncNow() = onOpen()

    suspend fun setPaused(paused: Boolean) = editing {
        dao.save(settings().copy(paused = paused))
        if (paused) {
            jobs.cancelAll()
            dao.releaseClaim(account)
        } else jobs.schedule()
    }

    suspend fun setUnmetered(unmetered: Boolean) = editing {
        val settings = settings().copy(unmetered = unmetered)
        dao.save(settings)
        jobs.cancelTransfers()
        if (!settings.paused) onOpen()
    }

    suspend fun pauseFile(uri: String) = editing {
        val row = dao.get(account, uri) ?: return@editing
        if (row.state !in setOf("Queued", "Uploading", "Retrying")) return@editing
        dao.update(row.copy(state = "Paused", error = null))
        if (row.state == "Uploading") jobs.cancelTransfers()
        if (!settings().paused) jobs.scan()
    }

    suspend fun cancel(uri: String) {
        val sessionId = editing {
            val row = dao.get(account, uri) ?: return@editing null
            if (row.recordingId != null) return@editing null
            dao.update(row.copy(state = "Cancelled", error = null))
            if (row.state == "Uploading") jobs.cancelTransfers()
            if (row.tree == null) releaseUnused(listOf(uri))
            if (!settings().paused) jobs.scan()
            row.sessionId
        } ?: return
        // Persist cancellation first. If offline, the abandoned server session
        // expires independently. Never delete the recording or local original.
        try {
            sessions.api(account).cancelUpload(sessionId)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // The receipt may also have finalized before cancellation.
        }
    }

    suspend fun retry(uri: String) = editing {
        val row = dao.get(account, uri) ?: return@editing
        if (row.recordingId != null || row.state == "Uploading" || row.state == "Baseline") return@editing
        val current = try {
            documents.inspect(uri.toUri())
        } catch (_: Exception) {
            dao.update(row.blocked("Cannot open this file. Grant access again."))
            return@editing
        }
        val next = if (current.sameVersion(row) && row.size > 0) {
            row.copy(state = "Queued", error = null, retryAt = 0)
        } else {
            if (row.bulkImportId != null) row.blocked("The original changed. Cancel this item and review the file in a new import.")
            else current.entry(account, row.tree, System.currentTimeMillis(), if (row.tree == null) "Queued" else "Checking")
        }
        dao.update(next)
        if (!settings().paused) jobs.scan()
    }

    suspend fun clear() = withContext(Dispatchers.IO) {
        state.withLock {
            jobs.cancelAll()
            val permissions = dao.manualFiles(account) + listOfNotNull(dao.settings(account)?.tree)
            dao.clear(account)
            cleared = true
            releaseUnused(permissions)
        }
    }

    internal suspend fun discover() = state.withLock {
        val policy = dao.settings(account) ?: return@withLock
        if (policy.paused || !active()) return@withLock
        val tree = policy.tree
        if (tree != null) {
            scanning.value = account
            try {
                // A manual selection takes priority, especially if the user chose to hold processing.
                val manual = dao.manualFiles(account).mapTo(mutableSetOf()) { documentKey(it.toUri()) }
                val inventory = documents.inventory(tree.toUri()).filterNot { documentKey(it.uri.toUri()) in manual }
                val previous = dao.inventory(account, tree).associateBy { it.uri }
                val now = System.currentTimeMillis()
                val scan = scanChanges(account, tree, now, inventory, previous)
                if (scan.changes.isNotEmpty()) dao.save(scan.changes)
                dao.save(policy.copy(lastScan = now, error = null))
                if (scan.checkAgain) jobs.checkAgain()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                dao.save(policy.copy(error = "Cannot scan this folder. Choose it again to restore access."))
            } finally {
                scanning.value = null
            }
        }
        scheduleTransfers(policy)
    }

    private suspend fun scheduleTransfers(policy: BackupSettings) {
        val now = System.currentTimeMillis()
        if (dao.next(account, now) != null) jobs.upload(policy.unmetered)
        else dao.earliestRetry(account)?.let { jobs.retry((it - now).coerceAtLeast(1000)) }
    }

    internal suspend fun transfer(unmetered: Boolean) = uploader.withLock {
        val session = sessions.account.value?.takeIf { it.key == account } ?: return@withLock
        val api = sessions.api(account)
        // Keep each run bounded. A missing upload checkpoint is recovered using
        // the server session and the request key in the row on the next run.
        repeat(8) {
            val row = claim(unmetered) ?: return@withLock
            val process = Transfer(api, System::currentTimeMillis, { UUID.randomUUID().toString() }) { item ->
                state.withLock {
                    val current = dao.get(account, item.uri)
                    if (!active() || current?.state != "Uploading" || row.observed != current.observed ||
                        settings().paused) throw CancellationException("Backup interrupted")
                    dao.update(item)
                }
            }
            try {
                process.run(row, documents.source(row))
            } catch (e: ApiException) {
                if (e.status != 401) throw e
                sessions.invalidate(session)
                return@withLock
            }
        }
        jobs.scan()
    }

    private suspend fun claim(unmetered: Boolean): QueueEntry? = state.withLock {
        val policy = dao.settings(account) ?: return@withLock null
        if (!active() || policy.paused || policy.unmetered != unmetered) return@withLock null
        val row = dao.claim(account, System.currentTimeMillis(), unmetered)
        if (row == null) {
            scheduleTransfers(policy)
            return@withLock null
        }
        row
    }

    private companion object {
        val state = Mutex()
        val uploader = Mutex()
        val scanning = MutableStateFlow<String?>(null)
        private var instance: BackupDatabase? = null

        @Synchronized
        fun database(context: Context): BackupDatabase = instance ?: Room.databaseBuilder<BackupDatabase>(
            context, context.getDatabasePath("callery.db").absolutePath,
        ).addMigrations(importMigration).setDriver(BundledSQLiteDriver()).build().also { instance = it }
    }
}
