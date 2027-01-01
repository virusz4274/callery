package com.getcallery.mobile.sync

import androidx.room.ConstructedBy
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.RoomDatabase
import androidx.room.RoomDatabaseConstructor
import androidx.room.Transaction
import androidx.room.Update
import androidx.room.Upsert
import androidx.room.migration.Migration
import androidx.sqlite.SQLiteConnection
import androidx.sqlite.execSQL
import kotlinx.coroutines.flow.Flow

@Entity
data class BackupSettings(
    @PrimaryKey val account: String,
    val tree: String? = null,
    val folder: String? = null,
    val paused: Boolean = false,
    val unmetered: Boolean = true,
    val lastScan: Long = 0,
    val error: String? = null,
)

@Entity(primaryKeys = ["account", "uri"])
data class QueueEntry(
    val account: String,
    val uri: String,
    val tree: String?,
    val name: String,
    val size: Long,
    val modified: Long?,
    val observed: Long,
    val state: String,
    val externalId: String? = null,
    val requestKey: String? = null,
    val sessionId: String? = null,
    val mode: String? = null,
    val progress: Long = 0,
    val recordingId: String? = null,
    val error: String? = null,
    val attempts: Int = 0,
    val retryAt: Long = 0,
    val bulkImportId: String? = null,
)

@Entity(primaryKeys = ["account", "cacheKey"])
data class CachedValue(val account: String, val cacheKey: String, val value: String, val updated: Long)

@Dao
abstract class BackupDao {
    @Query("SELECT * FROM BackupSettings WHERE account = :account")
    abstract suspend fun settings(account: String): BackupSettings?

    @Query("SELECT * FROM BackupSettings WHERE account = :account")
    abstract fun observeSettings(account: String): Flow<BackupSettings?>

    @Query("""SELECT * FROM QueueEntry WHERE account = :account
        AND state NOT IN ('Baseline', 'Cancelled') ORDER BY observed DESC""")
    abstract fun observeEntries(account: String): Flow<List<QueueEntry>>

    @Query("SELECT * FROM QueueEntry WHERE account = :account AND tree = :tree")
    abstract suspend fun inventory(account: String, tree: String): List<QueueEntry>

    @Query("SELECT * FROM QueueEntry WHERE account = :account AND uri = :uri")
    abstract suspend fun get(account: String, uri: String): QueueEntry?

    @Query("""SELECT * FROM QueueEntry WHERE account = :account AND
        state IN ('Queued', 'Uploading', 'Retrying') AND retryAt <= :now ORDER BY observed LIMIT 1""")
    abstract suspend fun next(account: String, now: Long): QueueEntry?

    @Query("SELECT MIN(retryAt) FROM QueueEntry WHERE account = :account AND state = 'Retrying'")
    abstract suspend fun earliestRetry(account: String): Long?

    @Query("UPDATE QueueEntry SET state = 'Queued' WHERE account = :account AND state = 'Uploading'")
    abstract suspend fun releaseClaim(account: String)

    @Query("SELECT uri FROM QueueEntry WHERE account = :account AND state NOT IN ('Baseline', 'Cancelled')")
    abstract suspend fun activeFiles(account: String): List<String>

    @Query("SELECT uri FROM QueueEntry WHERE account = :account AND tree IS NULL")
    abstract suspend fun manualFiles(account: String): List<String>

    // Android grants persist per application, including while an account is
    // waiting to reconnect. Release a URI only after its last queue lets go.
    @Query("""SELECT tree AS uri FROM BackupSettings WHERE tree IS NOT NULL
        UNION SELECT uri FROM QueueEntry WHERE tree IS NULL AND state != 'Cancelled'""")
    abstract suspend fun retainedPermissions(): List<String>

    @Query("""SELECT tree AS uri FROM BackupSettings WHERE tree IS NOT NULL
        UNION SELECT uri FROM QueueEntry WHERE tree IS NULL AND state != 'Cancelled' AND recordingId IS NULL""")
    abstract suspend fun protectedPermissions(): List<String>

    @Upsert abstract suspend fun save(settings: BackupSettings)
    @Upsert abstract suspend fun save(entries: List<QueueEntry>)
    @Upsert abstract suspend fun cache(value: CachedValue)

    @Query("SELECT value FROM CachedValue WHERE account = :account AND cacheKey = :key")
    abstract suspend fun cached(account: String, key: String): String?

    // Only the discovery path inserts. An interrupted uploader can never bring back
    // a job removed by logout, folder replacement or cancellation.
    @Update abstract suspend fun update(entry: QueueEntry): Int

    // The single uploader holds the process mutex for the duration of a run.
    // A row left Uploading by a previous process can be claimed immediately.
    @Transaction
    open suspend fun claim(account: String, now: Long, unmetered: Boolean): QueueEntry? {
        val policy = settings(account) ?: return null
        if (policy.paused || policy.unmetered != unmetered) return null
        val row = next(account, now) ?: return null
        return row.copy(state = "Uploading", error = null).also { update(it) }
    }

    @Query("DELETE FROM QueueEntry WHERE account = :account AND tree IS NOT NULL")
    protected abstract suspend fun removeFolder(account: String)

    @Transaction
    open suspend fun select(settings: BackupSettings, baseline: List<QueueEntry>) {
        removeFolder(settings.account)
        // A document provider can return the same URI from both pickers.
        // A folder baseline must not overwrite an existing manual import.
        val manual = manualFiles(settings.account).toSet()
        save(baseline.filterNot { it.uri in manual })
        save(settings)
    }

    @Query("DELETE FROM BackupSettings WHERE account = :account")
    protected abstract suspend fun deleteSettings(account: String)

    @Query("DELETE FROM QueueEntry WHERE account = :account")
    protected abstract suspend fun deleteEntries(account: String)

    @Query("DELETE FROM CachedValue WHERE account = :account")
    protected abstract suspend fun deleteCache(account: String)

    @Transaction
    open suspend fun clear(account: String) {
        deleteEntries(account)
        deleteSettings(account)
        deleteCache(account)
    }
}

val importMigration = object : Migration(1, 2) {
    override fun migrate(connection: SQLiteConnection) {
        connection.execSQL("ALTER TABLE QueueEntry ADD COLUMN bulkImportId TEXT")
    }
}

@Database(entities = [BackupSettings::class, QueueEntry::class, CachedValue::class], version = 2)
@ConstructedBy(BackupDatabaseConstructor::class)
abstract class BackupDatabase : RoomDatabase() {
    abstract fun backup(): BackupDao
}

@Suppress("KotlinNoActualForExpect")
expect object BackupDatabaseConstructor : RoomDatabaseConstructor<BackupDatabase> {
    override fun initialize(): BackupDatabase
}
