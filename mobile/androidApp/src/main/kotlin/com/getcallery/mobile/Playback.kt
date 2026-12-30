package com.getcallery.mobile

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.IBinder
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.getcallery.mobile.api.CalleryApi
import com.getcallery.mobile.api.Recording
import com.getcallery.mobile.auth.SessionManager
import com.getcallery.mobile.sync.BackupManager
import com.getcallery.mobile.sync.LocalFile
import com.getcallery.mobile.sync.MOBILE_SOURCE
import com.getcallery.mobile.sync.QueueEntry

/** A UI connection to the in-process service. The service owns the player and the playhead. */
class Playback(
    app: Context,
    val api: CalleryApi,
    val backup: BackupManager,
    private val report: (Throwable) -> Unit,
) : ServiceConnection {
    private val context = app.applicationContext
    private val sessions = SessionManager.get(context)
    private val owner = sessions.account.value
    private var service by mutableStateOf<PlaybackService?>(null)
    private var queued by mutableStateOf<Request?>(null)
    private var bound = context.bindService(
        Intent(context, PlaybackService::class.java).setAction(PlaybackService.LOCAL),
        this,
        Context.BIND_AUTO_CREATE,
    )

    private class Request(val recording: Recording, val uri: String?, val startMs: Long?)

    val item: Recording? get() = service?.item ?: queued?.recording
    val playing: Boolean get() = service?.playing == true
    val loading: Boolean get() = queued != null || service?.loading == true
    val position: Long get() = service?.position ?: 0L
    val duration: Long get() = service?.duration ?: 0L
    val speed: Float get() = service?.speed ?: 1f

    override fun onServiceConnected(name: ComponentName, binder: IBinder) {
        if (!bound || owner == null || sessions.account.value !== owner) return
        val connected = (binder as PlaybackService.LocalBinder).service
        service = connected
        connected.report = report
        queued?.let { play(it.recording, it.uri, it.startMs) }
        queued = null
    }

    override fun onServiceDisconnected(name: ComponentName) {
        service = null
    }

    fun play(recording: Recording, localUri: String? = null, startMs: Long? = null) {
        if (owner == null || owner.key != backup.account || owner !== sessions.account.value) return
        val current = service
        when {
            !bound -> report(IllegalStateException("Audio service unavailable"))
            current == null -> queued = Request(recording, localUri, startMs)
            else -> current.play(owner, api, backup, recording, localUri, startMs)
        }
    }

    fun toggle() { service?.toggle() }
    fun seek(ms: Long) { service?.seek(ms) }
    fun setRate(rate: Float) { service?.setRate(rate) }
    fun stop() {
        queued = null
        service?.stopPlayback()
    }

    /** Finishing the Activity must not interrupt audio or retain the old screen. */
    fun detach() {
        if (!bound) return
        bound = false
        queued = null
        service?.let { if (it.report === report) it.report = null }
        service = null
        context.unbindService(this)
    }

    fun close() {
        stop()
        detach()
    }
}

/** A SAF URI can be reused for different bytes of the same length. If the
 * provider has no modification time, verify the identity recorded at upload. */
internal suspend fun matchesLocalAudio(
    recording: Recording, file: LocalFile, entry: QueueEntry, fingerprint: suspend () -> String,
): Boolean {
    if (file.name != recording.fileName || file.size != recording.fileSize || !file.sameVersion(entry)) return false
    val deviceOnly = recording.id.startsWith("local:")
    if (!deviceOnly && entry.recordingId != recording.id) return false
    if (recording.source == MOBILE_SOURCE && recording.externalId != null && recording.externalId != entry.externalId) return false
    if ((file.modified ?: 0L) > 0) return true
    val expected = entry.externalId ?: return deviceOnly
    return fingerprint() == expected
}
