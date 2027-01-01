package com.getcallery.mobile.sync

import androidx.room.Room
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import java.nio.file.Files
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class BackupDatabaseTest {
    @Test
    fun replacingFolderAndClearingOneAccountPreservesOtherPermissionsAndManualHolds() = runBlocking {
        val directory = Files.createTempDirectory("callery-permissions")
        val db = Room.databaseBuilder<BackupDatabase>(name = directory.resolve("backup.db").toString())
            .setDriver(BundledSQLiteDriver()).build()
        try {
            val dao = db.backup()
            val manual = LocalFile("shared", "fixture.wav", 100, 10).entry("a", null, 1, "Paused").copy(bulkImportId = "held")
            val cancelled = manual.copy(uri = "cancelled", state = "Cancelled")
            val uploaded = manual.copy(uri = "uploaded").receipt("recording")
            dao.save(listOf(manual, manual.copy(account = "b"), cancelled, uploaded))
            dao.save(BackupSettings("b", tree = "folder"))
            dao.select(BackupSettings("a", tree = "folder"), listOf(manual.copy(tree = "folder", state = "Baseline", bulkImportId = null)))
            assertEquals(manual, dao.get("a", "shared"))
            dao.select(BackupSettings("a", tree = "replacement"), emptyList())
            assertEquals(setOf("folder", "replacement", "shared", "uploaded"), dao.retainedPermissions().toSet())
            assertEquals(setOf("folder", "replacement", "shared"), dao.protectedPermissions().toSet())
            dao.clear("a")
            assertEquals(setOf("folder", "shared"), dao.retainedPermissions().toSet())
            dao.clear("b")
            assertEquals(emptyList(), dao.retainedPermissions())
        } finally {
            db.close()
            directory.toFile().deleteRecursively()
        }
    }

    @Test
    fun restartResumesExistingSessionAndPreservesAccountBoundaries() = runBlocking {
        val directory = Files.createTempDirectory("callery-test")
        fun open() = Room.databaseBuilder<BackupDatabase>(
            name = directory.resolve("backup.db").toString(),
        ).setDriver(BundledSQLiteDriver()).build()
        val local = LocalFile("doc", "synthetic.wav", 2048, 10)
        val entry = local.entry("owner", "tree", 1, "Queued")
        var db = open()
        try {
            val dao = db.backup()
            dao.select(BackupSettings("owner", tree = "tree"), listOf(entry.copy(state = "Baseline")))
            assertNull(dao.claim("owner", 100, true))
            dao.save(listOf(entry))
            dao.save(BackupSettings("owner", paused = true))
            assertNull(dao.claim("owner", 100, true))
            dao.save(BackupSettings("owner"))
            assertNull(dao.claim("owner", 100, false))
            val claimed = requireNotNull(dao.claim("owner", 100, true))
            dao.update(claimed.copy(sessionId = "session", requestKey = "key"))
            dao.cache(CachedValue("owner", "library", "fixture", 12))
            db.close()
            db = open()
            val restored = db.backup()
            assertNull(restored.get("other", "doc"))
            assertNull(restored.cached("other", "library"))
            assertEquals("fixture", restored.cached("owner", "library"))
            val upload = requireNotNull(restored.claim("owner", 101, true))
            assertEquals("session", upload.sessionId)
            assertEquals("key", upload.requestKey)
            restored.update(upload.receipt("recording"))
            assertNull(restored.claim("owner", 102, true))
            restored.clear("owner")
            assertNull(restored.cached("owner", "library"))
            assertEquals(0, restored.update(upload))
            assertNull(restored.get("owner", "doc"))
        } finally {
            db.close()
            directory.toFile().deleteRecursively()
        }
    }
}
