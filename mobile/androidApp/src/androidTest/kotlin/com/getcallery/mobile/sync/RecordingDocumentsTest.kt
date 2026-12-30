package com.getcallery.mobile.sync

import android.content.ContentProvider
import android.content.ContentResolver
import android.content.ContentValues
import android.content.pm.ProviderInfo
import android.database.MatrixCursor
import android.net.Uri
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import androidx.room.Room
import androidx.sqlite.execSQL
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import com.getcallery.mobile.api.CalleryApi
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import io.ktor.http.HttpStatusCode
import io.ktor.utils.io.ByteChannel
import io.ktor.utils.io.readFully
import java.io.File
import java.util.UUID
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Exercises Android cursor, descriptor, URI and Room code without access to any device audio. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 29)
class RecordingDocumentsTest {
    @Test
    fun folderBackupResumesAfterReopeningTheQueueWithoutSendingConfirmedParts() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val name = "fixture-${UUID.randomUUID()}.db"
        fun openQueue() = Room.databaseBuilder<BackupDatabase>(context, context.getDatabasePath(name).absolutePath)
            .setDriver(BundledSQLiteDriver()).build()
        val original = File.createTempFile("synthetic", ".wav", context.cacheDir)
        val bytes = ByteArray(100_000) { (it % 173).toByte() }
        val attempts = mutableListOf<Int>()
        var sessions = 0
        val engine = MockEngine { request ->
            if (request.url.host == "storage.example") {
                assertNull(request.headers["Authorization"])
                val part = request.url.encodedPath.removePrefix("/").toInt()
                attempts.add(part)
                assertArrayEquals(bytes.copyOfRange((part - 1) * 50_000, part * 50_000), request.body.toByteArray())
                return@MockEngine respond("", if (attempts.size == 2) HttpStatusCode.ServiceUnavailable else HttpStatusCode.OK)
            }
            assertEquals("instance.example", request.url.host)
            val public = request.url.encodedPath == "/api/v1/capabilities"
            assertEquals(if (public) null else "Bearer fixture", request.headers["Authorization"])
            val data = when (request.url.encodedPath) {
                "/api/v1/capabilities" -> """{"uploadModes":["direct-multipart"],"maxFileSize":200000,"simpleUploadMaxFileSize":0,"formats":["wav"],"partSize":50000}"""
                "/api/v1/uploads" -> {
                    sessions++
                    """{"id":"session","fileSize":100000,"state":"uploading"}"""
                }
                "/api/v1/uploads/session" -> {
                    val confirmed = if (attempts.isEmpty()) "" else """{"partNumber":1,"size":50000}"""
                    """{"id":"session","fileSize":100000,"state":"uploading","partSize":50000,"partCount":2,"parts":[$confirmed]}"""
                }
                "/api/v1/uploads/session/parts" -> {
                    val numbers = if (attempts.isEmpty()) listOf(1, 2) else listOf(2)
                    val signed = numbers.joinToString { """{"partNumber":$it,"size":50000,"method":"PUT","url":"https://storage.example/$it"}""" }
                    """{"parts":[$signed]}"""
                }
                "/api/v1/uploads/session/complete" -> """{"id":"session","fileSize":100000,"state":"completed","recordingId":"receipt"}"""
                else -> throw AssertionError("Unexpected endpoint")
            }
            respond("""{"data":$data}""")
        }
        val http = HttpClient(engine) { followRedirects = false }
        var db = openQueue()
        try {
            val provider = FixtureProvider(original)
            provider.attachInfo(context, ProviderInfo().apply { authority = "synthetic.example" })
            val documents = RecordingDocuments(ContentResolver.wrap(provider))
            val tree = DocumentsContract.buildTreeDocumentUri("synthetic.example", "folder")
            val folder = tree.toString()
            db.backup().select(BackupSettings("owner", folder), documents.inventory(tree).map {
                it.entry("owner", folder, 0, "Baseline")
            })
            original.writeBytes(bytes)
            provider.showNew = true
            for (now in listOf(1L, 1L + STABILITY_DELAY_MS)) {
                val previous = db.backup().inventory("owner", folder).associateBy { it.uri }
                db.backup().save(scanChanges("owner", folder, now, documents.inventory(tree), previous).changes)
            }
            suspend fun transfer(now: Long): QueueEntry {
                val dao = db.backup()
                val row = requireNotNull(dao.claim("owner", now, true))
                val api = CalleryApi(http, "https://instance.example") { "fixture" }
                Transfer(api, { now }, { "key" }) { assertEquals(1, dao.update(it)) }.run(row, documents.source(row))
                return requireNotNull(dao.get("owner", row.uri))
            }
            val retry = transfer(1 + STABILITY_DELAY_MS)
            assertEquals("Retrying", retry.state)
            assertEquals(50_000L, retry.progress)
            db.close()
            db = openQueue()
            assertNull(db.backup().claim("owner", retry.retryAt - 1, true))
            assertNull(db.backup().claim("owner", retry.retryAt, false))
            val result = transfer(retry.retryAt)
            assertEquals("receipt", result.recordingId)
            assertEquals("Backed up", result.state)
            assertEquals(listOf(1, 2, 2), attempts)
            assertEquals(1, sessions)
            assertNull(db.backup().claim("owner", Long.MAX_VALUE, true))
        } finally {
            http.close()
            db.close()
            context.deleteDatabase(name)
            original.delete()
        }
        Unit
    }

    @Test
    fun migrationPreservesPendingUploadsWithoutAddingAHold() {
        BundledSQLiteDriver().open(":memory:").use { db ->
            db.execSQL("CREATE TABLE QueueEntry(uri TEXT, sessionId TEXT)")
            db.execSQL("INSERT INTO QueueEntry VALUES ('demo','in-flight')")
            importMigration.migrate(db)
            db.prepare("SELECT sessionId, bulkImportId FROM QueueEntry").use { row ->
                assertTrue(row.step())
                assertEquals("in-flight", row.getText(0))
                assertTrue(row.isNull(1))
            }
        }
    }

    @Test
    fun newRecordingsOnlyWithStableRangeReads() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val db = Room.inMemoryDatabaseBuilder<BackupDatabase>(context)
            .setDriver(BundledSQLiteDriver()).build()
        val original = File.createTempFile("synthetic", ".wav", context.cacheDir)
        try {
            val fixture = FixtureProvider(original)
            fixture.attachInfo(context, ProviderInfo().apply { authority = "synthetic.example" })
            val documents = RecordingDocuments(ContentResolver.wrap(fixture))
            val tree = DocumentsContract.buildTreeDocumentUri("synthetic.example", "folder")
            val folder = tree.toString()
            val dao = db.backup()
            fixture.loading = true
            assertTrue(runCatching { documents.inventory(tree) }.isFailure)
            assertNull(dao.settings("user"))
            fixture.loading = false
            val baseline = documents.inventory(tree).single()
            assertEquals("before.wav", baseline.name)
            dao.select(BackupSettings("user", folder), listOf(baseline.entry("user", folder, 0, "Baseline")))
            val bytes = ByteArray(180_000) { (it % 179).toByte() }
            original.writeBytes(bytes)
            fixture.showNew = true
            suspend fun scan(now: Long) {
                val previous = dao.inventory("user", folder).associateBy { it.uri }
                dao.save(documents.inventory(tree).mapNotNull {
                    it.discover("user", folder, now, previous[it.uri])
                })
            }
            scan(1)
            assertNull(dao.claim("user", 1, true))
            scan(1 + STABILITY_DELAY_MS)
            val selected = requireNotNull(dao.claim("user", STABILITY_DELAY_MS + 1, true))
            assertEquals("after.wav", selected.name)
            val key = DocumentsContract.getDocumentId(Uri.parse(selected.uri))
            assertEquals(documentKey(Uri.parse(selected.uri)), documentKey(DocumentsContract.buildDocumentUri("synthetic.example", key)))
            dao.update(selected.copy(bulkImportId = "held", state = "Paused"))
            assertNull(dao.claim("user", STABILITY_DELAY_MS + 1, true))
            assertEquals(listOf(selected.uri), dao.activeFiles("user"))
            dao.update(requireNotNull(dao.get("user", selected.uri)).copy(state = "Queued"))
            assertEquals("held", dao.claim("user", STABILITY_DELAY_MS + 1, true)?.bulkImportId)
            val source = documents.source(selected)
            assertTrue(source.fingerprint().matches(Regex("v1-[a-f0-9]{64}")))
            val output = ByteChannel()
            source.writeRange(70_120, 96, output)
            output.flushAndClose()
            val actual = ByteArray(96)
            output.readFully(actual)
            assertArrayEquals(bytes.copyOfRange(70_120, 70_216), actual)
            source.verify()
            original.appendBytes(byteArrayOf(1))
            assertTrue(runCatching { source.verify() }.exceptionOrNull() is LocalRecordingUnavailable)
        } finally {
            db.close()
            original.delete()
        }
        Unit
    }
}

/** A private, in-process cursor provider. No registration or permissions on the phone. */
private class FixtureProvider(private val sample: File) : ContentProvider() {
    var loading = false
    var showNew = false

    override fun onCreate() = true

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): MatrixCursor {
        val cursor = MatrixCursor(requireNotNull(projection))
        if (loading) cursor.extras = Bundle().apply { putBoolean(DocumentsContract.EXTRA_LOADING, true) }
        if (uri.lastPathSegment == "children") {
            cursor.addRow(arrayOf<Any?>("old", "before.wav", 104, 42, "audio/wav"))
            cursor.addRow(arrayOf<Any?>("other", "ignore.txt", 112, 43, "text/plain"))
            cursor.addRow(arrayOf<Any?>("folder2", "nested.wav", 0, 15, DocumentsContract.Document.MIME_TYPE_DIR))
        }
        if (showNew) cursor.addRow(arrayOf<Any?>("new", "after.wav", sample.length(), 88, "audio/wav"))
        return cursor
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        check(mode == "r" && uri.lastPathSegment == "new")
        return ParcelFileDescriptor.open(sample, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun getType(uri: Uri) = "audio/wav"
    override fun insert(uri: Uri, values: ContentValues?): Uri = error("Read only")
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int =
        error("Read only")
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = error("Read only")
}
