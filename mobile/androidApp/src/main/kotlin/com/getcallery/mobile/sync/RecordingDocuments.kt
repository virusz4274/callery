package com.getcallery.mobile.sync

import android.content.ContentResolver
import android.content.Intent
import android.database.Cursor
import android.net.Uri
import androidx.core.net.toUri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import io.ktor.utils.io.ByteWriteChannel
import io.ktor.utils.io.writeFully
import java.io.FileInputStream
import java.io.IOException
import java.security.MessageDigest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

// Android returns different URIs for one document through folder and file pickers.
internal fun documentKey(uri: Uri): String = try {
    "${uri.authority}/${DocumentsContract.getDocumentId(uri)}"
} catch (_: IllegalArgumentException) { uri.toString() }

/** Only inspect the folder selected in the picker. Never follow links into other folders. */
internal class RecordingDocuments(private val resolver: ContentResolver) {
    fun retain(uri: Uri) {
        require(uri.scheme == ContentResolver.SCHEME_CONTENT)
        resolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }

    fun release(uri: String) {
        try {
            resolver.releasePersistableUriPermission(uri.toUri(), Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (_: SecurityException) {
            // Revoked externally.
        }
    }

    fun folderName(tree: Uri): String {
        val root = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        return inspect(root).name
    }

    suspend fun inventory(tree: Uri): List<LocalFile> {
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        val records = mutableListOf<LocalFile>()
        checkNotNull(resolver.query(children, projection, null, null, null)).use { cursor ->
            checkComplete(cursor)
            while (cursor.moveToNext()) {
                currentCoroutineContext().ensureActive()
                if (cursor.getString(4) == Document.MIME_TYPE_DIR) continue
                val document = DocumentsContract.buildDocumentUriUsingTree(tree, checkNotNull(cursor.getString(0)))
                val file = cursor.file(document)
                if (file.name.substringAfterLast('.', "").lowercase() in audio) records += file
            }
            checkComplete(cursor)
        }
        return records
    }

    private fun checkComplete(cursor: Cursor) {
        val extras = cursor.extras
        check(!extras.getBoolean(DocumentsContract.EXTRA_LOADING) && !extras.containsKey(DocumentsContract.EXTRA_ERROR))
        check(extras.getInt(ContentResolver.EXTRA_TOTAL_COUNT, -1) <= cursor.count)
    }

    fun inspect(uri: Uri): LocalFile {
        require(uri.scheme == ContentResolver.SCHEME_CONTENT)
        return checkNotNull(resolver.query(uri, projection, null, null, null)).use { cursor ->
            check(cursor.moveToFirst())
            cursor.file(uri)
        }
    }

    private fun Cursor.file(uri: Uri) = LocalFile(
        uri.toString(),
        checkNotNull(getString(1)),
        if (isNull(2)) -1 else getLong(2),
        if (isNull(3)) null else getLong(3),
    )

    companion object {
        private val audio = setOf("mp3", "wav", "m4a", "mp4", "webm")
        private val projection = arrayOf(
            Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_SIZE,
            Document.COLUMN_LAST_MODIFIED, Document.COLUMN_MIME_TYPE,
        )
    }

    fun source(entry: QueueEntry) = object : RecordingSource {
        private val uri = entry.uri.toUri()

        private suspend fun read(offset: Long, length: Long, consume: suspend (ByteArray, Int) -> Unit) =
            withContext(Dispatchers.IO) {
                try {
                    check(inspect(uri).sameVersion(entry))
                    checkNotNull(resolver.openInputStream(uri)).use { input ->
                        // Local SAF streams normally expose a seekable descriptor. For
                        // a pipe, skip by reading rather than buffering the entire file.
                        val buffer = ByteArray(64 * 1024)
                        var skip = offset
                        if (offset > 0 && input is FileInputStream) {
                            try {
                                input.channel.position(input.channel.position() + offset)
                                skip = 0
                            } catch (_: IOException) {
                                // A document provider may be backed by a pipe.
                            }
                        }
                        while (skip > 0) {
                            currentCoroutineContext().ensureActive()
                            val count = input.read(buffer, 0, minOf(skip, buffer.size.toLong()).toInt())
                            check(count > 0)
                            skip -= count
                        }
                        var left = length
                        while (left > 0) {
                            currentCoroutineContext().ensureActive()
                            val count = input.read(buffer, 0, minOf(left, buffer.size.toLong()).toInt())
                            check(count > 0)
                            consume(buffer, count)
                            left -= count
                        }
                        if (offset + length == entry.size) check(input.read() == -1)
                    }
                    check(inspect(uri).sameVersion(entry))
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failed: TransmissionFailure) {
                    throw failed
                } catch (_: Exception) {
                    throw LocalRecordingUnavailable()
                }
            }

        override suspend fun fingerprint(): String {
            val digest = MessageDigest.getInstance("SHA-256")
            read(0, entry.size) { buffer, count -> digest.update(buffer, 0, count) }
            return "v1-" + digest.digest().joinToString("") { "%02x".format(it) }
        }

        override suspend fun writeRange(offset: Long, length: Long, output: ByteWriteChannel) {
            read(offset, length) { buffer, count ->
                try {
                    output.writeFully(buffer, 0, count)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    throw TransmissionFailure()
                }
            }
        }

        override suspend fun verify() = withContext(Dispatchers.IO) {
            try {
                check(inspect(uri).sameVersion(entry))
            } catch (_: Exception) {
                throw LocalRecordingUnavailable()
            }
        }
    }

    private class TransmissionFailure : IOException()
}
