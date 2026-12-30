package com.getcallery.mobile

import android.app.PendingIntent
import android.content.Intent
import android.net.Uri
import android.os.Binder
import android.os.IBinder
import android.os.Process
import androidx.compose.runtime.*
import androidx.core.net.toUri
import androidx.media3.common.*
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import com.getcallery.mobile.api.ApiException
import com.getcallery.mobile.api.CalleryApi
import com.getcallery.mobile.api.Recording
import com.getcallery.mobile.auth.Session
import com.getcallery.mobile.auth.SessionManager
import com.getcallery.mobile.sync.BackupManager
import com.getcallery.mobile.sync.RecordingDocuments
import java.io.FileNotFoundException
import java.io.IOException
import kotlinx.coroutines.*

@androidx.annotation.OptIn(UnstableApi::class)
class PlaybackService : MediaSessionService(), Player.Listener {
    internal companion object { const val LOCAL = "com.getcallery.mobile.BIND_PLAYBACK" }
    internal inner class LocalBinder : Binder() { val service get() = this@PlaybackService }

    private class Track(
        val owner: Session, val api: CalleryApi, val backup: BackupManager,
        val recording: Recording, val local: Uri?,
    ) {
        val bookmark = "position.${recording.id}"
        var usingLocal = local != null
        var renewed = false
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val auth by lazy { SessionManager.get(this) }
    private lateinit var player: ExoPlayer
    private lateinit var mediaSession: MediaSession
    private var track: Track? = null
    private var preparing: Job? = null
    private var ticking: Job? = null
    private var fetching = false
    private val generic = MediaMetadata.Builder().setTitle("Callery").setArtist("Recording").build()
    internal var report: ((Throwable) -> Unit)? = null
    internal var item by mutableStateOf<Recording?>(null)
        private set
    internal var playing by mutableStateOf(false)
        private set
    internal var loading by mutableStateOf(false)
        private set
    internal var position by mutableLongStateOf(0L)
        private set
    internal var duration by mutableLongStateOf(0L)
        private set
    internal var speed by mutableFloatStateOf(1f)
        private set

    override fun onCreate() {
        super.onCreate()
        val speech = AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_SPEECH).build()
        player = ExoPlayer.Builder(this)
            .setAudioAttributes(speech, true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_LOCAL)
            .setUsePlatformDiagnostics(false)
            .setSeekBackIncrementMs(10_000)
            .setSeekForwardIncrementMs(10_000)
            .build()
        player.addListener(this)
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE,
        )
        // The phone's lock screen, Bluetooth and notification listeners get neither
        // recording identifiers nor title, artist or artwork embedded in the file.
        val publicPlayer = object : ForwardingSimpleBasePlayer(player) {
            override fun getState(): SimpleBasePlayer.State {
                val state = super.getState()
                return state.buildUpon().setPlaylist(state.timeline, Tracks.EMPTY, generic).build()
            }
        }
        mediaSession = MediaSession.Builder(this, publicPlayer)
            .setSessionActivity(open)
            .setCallback(object : MediaSession.Callback {
                override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
                    if (!controller.isTrusted && controller.uid != Process.myUid() &&
                        !session.isMediaNotificationController(controller)) return MediaSession.ConnectionResult.reject()
                    val commands = Player.Commands.Builder().addAll(
                        Player.COMMAND_PLAY_PAUSE, Player.COMMAND_PREPARE, Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM,
                        Player.COMMAND_SEEK_BACK, Player.COMMAND_SEEK_FORWARD, Player.COMMAND_GET_METADATA,
                        Player.COMMAND_GET_CURRENT_MEDIA_ITEM, Player.COMMAND_GET_TIMELINE,
                    ).build()
                    return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                        .setAvailablePlayerCommands(commands).build()
                }
            }).build()
        addSession(mediaSession)
        scope.launch {
            auth.account.collect { active ->
                if (track != null && track?.owner !== active) stopPlayback()
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? {
        val binder = super.onBind(intent)
        return if (intent?.action == LOCAL) LocalBinder() else binder
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo) = mediaSession

    internal fun play(
        owner: Session, api: CalleryApi, backup: BackupManager,
        recording: Recording, localUri: String?, startMs: Long?,
    ) {
        if (owner !== auth.account.value) return
        if (owner === track?.owner && recording.id == item?.id && (startMs == null || !fetching)) {
            if (startMs == null) toggle() else {
                seek(startMs)
                player.play()
            }
            return
        }
        clear()
        val local = localUri?.toUri()?.takeIf { it.scheme == "content" }
        val next = Track(owner, api, backup, recording, local)
        track = next
        item = recording
        duration = (recording.duration * 1000).toLong().coerceAtLeast(0)
        prepare(next, startMs)
    }

    private fun prepare(next: Track, startMs: Long?) {
        ticking?.cancel()
        ticking = null
        fetching = true
        loading = true
        playing = false
        preparing = scope.launch {
            try {
                val start = startMs ?: next.backup.cached(next.bookmark)?.toLongOrNull() ?: 0L
                val local = next.local?.takeIf { next.usingLocal && matchesFile(it, next) }
                next.usingLocal = local != null
                val uri = when {
                    local != null -> local
                    next.recording.id.startsWith("local:") -> throw IOException("Local audio unavailable")
                    else -> next.api.download(next.recording.id).url.toUri()
                }
                ensureActive()
                if (auth.account.value !== next.owner || track !== next) return@launch
                val factory = DefaultDataSource.Factory(this@PlaybackService)
                val source = ProgressiveMediaSource.Factory(DataSource.Factory {
                    PrivateAudio(factory.createDataSource(), uri)
                }).setLoadErrorHandlingPolicy(AudioRetryPolicy)
                    .createMediaSource(MediaItem.Builder().setUri(OPAQUE_URI).setMediaMetadata(generic).build())
                position = if (duration > 0 && start >= duration && startMs == null) 0 else bounded(start)
                player.setMediaSource(source, position)
                fetching = false
                player.setPlaybackSpeed(speed)
                player.prepare()
                player.play()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (track === next) {
                    if (failure is ApiException && failure.status == 401) auth.invalidate(next.owner)
                    report?.invoke(failure)
                    stopPlayback()
                }
            }
        }
    }

    /** A recording app can replace the document at a previously backed-up URI. */
    private suspend fun matchesFile(uri: Uri, next: Track) = withContext(Dispatchers.IO) {
        try {
            val documents = RecordingDocuments(contentResolver)
            val entry = next.backup.playbackEntry(uri.toString()) ?: return@withContext false
            matchesLocalAudio(next.recording, documents.inspect(uri), entry) {
                documents.source(entry).fingerprint()
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            false
        }
    }

    override fun onPlayerError(error: PlaybackException) {
        val failed = track ?: return
        if (fetching) return
        val expired = generateSequence<Throwable>(error) { it.cause }.any { it is ExpiredLink }
        if (failed.usingLocal && !failed.recording.id.startsWith("local:")) {
            failed.usingLocal = false
        } else if (expired && !failed.renewed) {
            failed.renewed = true
        } else {
            report?.invoke(IOException("Playback failed"))
            stopPlayback()
            return
        }
        prepare(failed, position)
    }

    override fun onEvents(player: Player, events: Player.Events) {
        if (track == null || fetching) return
        playing = player.isPlaying
        loading = player.playbackState == Player.STATE_BUFFERING
        speed = player.playbackParameters.speed
        if (player.duration > 0) duration = player.duration
        position = player.currentPosition.coerceAtLeast(0)
        if (!playing) {
            ticking?.cancel()
            ticking = null
            if (player.playbackState == Player.STATE_ENDED) bookmark(0)
            else if (player.playbackState == Player.STATE_READY) bookmark(position)
        } else if (ticking == null) {
            // A long recording may outlive several links. Permit another refresh
            // after successful playback, but never loop on a rejected new URL.
            track?.renewed = false
            ticking = scope.launch {
                var updates = 0
                while (isActive) {
                    delay(250)
                    position = player.currentPosition.coerceAtLeast(0)
                    if (++updates % 20 == 0) bookmark(position)
                }
            }
        }
    }

    private fun bookmark(ms: Long) {
        val active = track ?: return
        scope.launch {
            try {
                active.backup.cache(active.bookmark, ms.toString())
                if (!active.recording.id.startsWith("local:")) active.backup.cache("lastPlayed", active.recording.id)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // A failed checkpoint should never interrupt audio.
            }
        }
    }

    internal fun toggle() {
        if (track == null) return
        if (fetching) stopPlayback()
        else if (player.playbackState == Player.STATE_ENDED) {
            player.seekTo(0)
            player.play()
        } else if (player.playWhenReady) player.pause() else player.play()
    }

    private fun bounded(ms: Long) = ms.coerceIn(0, duration.takeIf { it > 0 } ?: Long.MAX_VALUE)

    internal fun seek(ms: Long) {
        if (track == null || fetching) return
        position = bounded(ms)
        player.seekTo(position)
    }

    internal fun setRate(rate: Float) {
        if (!rate.isFinite()) return
        speed = rate.coerceIn(0.5f, 3f)
        player.setPlaybackSpeed(speed)
    }

    private fun clear() {
        if (!fetching && player.playbackState != Player.STATE_ENDED && position > 0) bookmark(position)
        preparing?.cancel()
        ticking?.cancel()
        ticking = null
        track = null
        player.stop()
        player.clearMediaItems()
        item = null
        fetching = false
        loading = false
        playing = false
        position = 0
        duration = 0
    }

    internal fun stopPlayback() {
        clear()
        pauseAllPlayersAndStopSelf()
    }

    override fun onDestroy() {
        scope.cancel()
        player.removeListener(this)
        mediaSession.release()
        player.release()
        super.onDestroy()
    }
}

private val OPAQUE_URI: Uri = "callery://audio".toUri()
private class ExpiredLink : IOException("Playback link expired")

@androidx.annotation.OptIn(UnstableApi::class)
private object AudioRetryPolicy : DefaultLoadErrorHandlingPolicy() {
    override fun getRetryDelayMsFor(loadErrorInfo: LoadErrorHandlingPolicy.LoadErrorInfo): Long =
        if (loadErrorInfo.exception is ExpiredLink) C.TIME_UNSET else super.getRetryDelayMsFor(loadErrorInfo)
}

/** Resolve privately at the I/O boundary. Neither the media timeline nor an
 * upstream exception logged by ExoPlayer should carry a signed URL or file URI. */
@androidx.annotation.OptIn(UnstableApi::class)
private class PrivateAudio(private val stream: DataSource, private val source: Uri) : DataSource by stream {
    override fun getUri(): Uri = OPAQUE_URI
    override fun open(dataSpec: DataSpec) = sanitized { stream.open(dataSpec.withUri(source)) }
    override fun read(buffer: ByteArray, offset: Int, length: Int) = sanitized { stream.read(buffer, offset, length) }
    override fun close() = sanitized { stream.close() }

    private inline fun <T> sanitized(block: () -> T): T = try {
        block()
    } catch (response: HttpDataSource.InvalidResponseCodeException) {
        if (response.responseCode == 401 || response.responseCode == 403) throw ExpiredLink()
        throw IOException("Audio request failed")
    } catch (_: Exception) {
        if (source.scheme == "content") throw FileNotFoundException("Local audio unavailable")
        throw IOException("Audio unavailable")
    }
}
