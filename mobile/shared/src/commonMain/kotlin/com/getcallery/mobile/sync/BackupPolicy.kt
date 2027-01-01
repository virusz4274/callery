package com.getcallery.mobile.sync

data class BackupFile(
    val uri: String,
    val name: String,
    val size: Long,
    val state: String,
    val recordingId: String?,
    val error: String?,
    val progress: Long = 0,
)

data class BackupStatus(
    val folder: String? = null,
    val paused: Boolean = false,
    val unmetered: Boolean = true,
    val lastScan: Long = 0,
    val error: String? = null,
    val files: List<BackupFile> = emptyList(),
    val pending: Int = 0,
    val uploaded: Int = 0,
    val scanning: Boolean = false,
)

const val STABILITY_DELAY_MS = 10_000L
const val MOBILE_SOURCE = "callery-mobile"

data class LocalFile(val uri: String, val name: String, val size: Long, val modified: Long?) {
    fun entry(account: String, tree: String?, now: Long, state: String) =
        QueueEntry(account, uri, tree, name, size, modified, now, state)

    fun sameVersion(row: QueueEntry): Boolean =
        uri == row.uri && name == row.name && size == row.size && modified == row.modified

    /** A replacement under the same document URI starts with a fresh stability check. */
    fun discover(account: String, tree: String, now: Long, previous: QueueEntry?): QueueEntry? {
        if (previous == null) return entry(account, tree, now, "Checking")
        if (!sameVersion(previous)) {
            // A provider can temporarily omit size or modification time. Require evidence
            // of a replacement before dropping an earlier receipt or cancellation.
            val replacement = size > 0 && (name != previous.name || previous.size > 0 && size != previous.size ||
                modified != null && previous.modified != null && modified != previous.modified)
            val restart = when (previous.state) {
                "Checking" -> true
                "Baseline", "Cancelled", "Backed up" -> replacement
                "Needs attention" -> replacement || size > 0 && previous.size <= 0 && previous.externalId == null
                else -> false
            }
            return if (restart) entry(account, tree, now, "Checking") else null
        }
        if (previous.state != "Checking" || now - previous.observed < STABILITY_DELAY_MS) return null
        return if (size <= 0) previous.blocked("Cannot read the file size. Wait for recording to finish, then retry.")
        else previous.copy(state = "Queued")
    }
}

fun QueueEntry.blocked(message: String) = copy(state = "Needs attention", error = message, retryAt = 0)

data class ScanChanges(val changes: List<QueueEntry>, val checkAgain: Boolean)

fun scanChanges(
    account: String,
    tree: String,
    now: Long,
    files: List<LocalFile>,
    previous: Map<String, QueueEntry>,
): ScanChanges {
    val changes = mutableListOf<QueueEntry>()
    val checking = previous.values.filter { it.state == "Checking" }.associateBy { it.uri }.toMutableMap()
    var checkAgain = false
    for (file in files) {
        checking.remove(file.uri)
        val last = previous[file.uri]
        val row = file.discover(account, tree, now, last)
        if (row != null) changes.add(row)
        if ((row ?: last)?.state == "Checking") checkAgain = true
    }
    for (missing in checking.values) {
        changes.add(missing.blocked("File moved before upload. Choose it again."))
    }
    return ScanChanges(changes, checkAgain)
}

fun QueueEntry.retryLater(now: Long, message: String, retrySeconds: Long? = null): QueueEntry {
    val delay = maxOf(30L shl attempts.coerceIn(0, 7), retrySeconds ?: 0)
    return copy(
        state = "Retrying",
        retryAt = now + delay.coerceAtMost((Long.MAX_VALUE - now) / 1000) * 1000,
        attempts = attempts + 1,
        error = message,
    )
}

fun QueueEntry.receipt(id: String): QueueEntry {
    require(id.isNotBlank())
    return copy(state = "Backed up", recordingId = id, error = null, progress = size, retryAt = 0)
}

fun backupStatus(settings: BackupSettings?, rows: List<QueueEntry>, scanning: Boolean): BackupStatus =
    BackupStatus(
        folder = settings?.folder,
        paused = settings?.paused ?: false,
        unmetered = settings?.unmetered ?: true,
        lastScan = settings?.lastScan ?: 0,
        error = settings?.error,
        files = rows.map { BackupFile(it.uri, it.name, it.size, it.state, it.recordingId, it.error, it.progress) },
        pending = rows.count { it.state in listOf("Checking", "Queued", "Uploading", "Retrying") },
        uploaded = rows.count { it.recordingId != null },
        scanning = scanning,
    )
