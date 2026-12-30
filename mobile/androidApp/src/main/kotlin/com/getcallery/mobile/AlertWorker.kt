package com.getcallery.mobile

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.edit
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.getcallery.mobile.api.ApiException
import com.getcallery.mobile.api.Inbox
import com.getcallery.mobile.api.inbox
import com.getcallery.mobile.auth.Session
import com.getcallery.mobile.auth.SessionManager
import com.getcallery.mobile.auth.digest
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Use the bounded, newest-first inbox page as a baseline. Never copy notice content to disk. */
internal fun Inbox.noticeKeys() = notifications.mapTo(mutableSetOf()) { digest(it.id) }
internal fun Inbox.hasNewUnread(previous: Set<String>) =
    unreadCount > 0 && notifications.any { !it.isRead && digest(it.id) !in previous }

class AlertWorker(context: Context, parameters: WorkerParameters) : CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val context = applicationContext
        val sessions = SessionManager.get(context)
        val owner = try { sessions.restore() }
        catch (e: CancellationException) { throw e }
        catch (_: Exception) { return@withContext Result.retry() }
        reconcile(context, owner)
        if (owner == null || !selected(context, owner, id.toString())) return@withContext Result.success()
        try {
            val page = sessions.api(owner.key).inbox()
            if (!isStopped) deliver(context, owner, id.toString(), page)
            Result.success()
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            when (e.status) {
                401 -> {
                    sessions.invalidate(owner)
                    reconcile(context, sessions.account.value)
                    Result.success()
                }
                403, 404 -> {
                    if (selected(context, owner, id.toString())) disable(context, owner.key)
                    Result.success()
                }
                else -> Result.retry()
            }
        } catch (_: Exception) {
            // Never include request, account or notification details in WorkManager diagnostics.
            Result.retry()
        }
    }

    companion object {
        const val OPEN_INBOX = "com.getcallery.mobile.OPEN_INBOX"
        private const val WORK = "callery.alerts"
        private const val CHANNEL = "inbox"
        private const val NOTICE = 2107

        private fun prefs(context: Context) = context.getSharedPreferences(WORK, Context.MODE_PRIVATE)
        private fun manager(context: Context) = checkNotNull(context.getSystemService(NotificationManager::class.java))

        internal fun enabled(context: Context, owner: Session) =
            prefs(context).getString("owner", null) == owner.key

        internal fun allowed(context: Context): Boolean {
            val manager = manager(context)
            return manager.areNotificationsEnabled() &&
                manager.getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE
        }

        @Synchronized
        internal fun enable(context: Context, owner: Session, baseline: Inbox) {
            check(SessionManager.get(context).account.value === owner && "notifications:manage" in owner.scopes)
            manager(context).createNotificationChannel(NotificationChannel(
                CHANNEL, "Callery updates", NotificationManager.IMPORTANCE_DEFAULT,
            ))
            check(allowed(context))
            val request = PeriodicWorkRequestBuilder<AlertWorker>(15, TimeUnit.MINUTES)
                .setInitialDelay(15, TimeUnit.MINUTES)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            prefs(context).edit {
                putString("owner", owner.key)
                putString("job", request.id.toString())
                putStringSet("seen", baseline.noticeKeys())
            }
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                WORK, ExistingPeriodicWorkPolicy.CANCEL_AND_REENQUEUE, request,
            )
        }

        @Synchronized
        internal fun reconcile(context: Context, session: Session?) {
            if (SessionManager.get(context).account.value !== session) return
            val key = prefs(context).getString("owner", null) ?: return
            if (session == null || key != session.key || "notifications:manage" !in session.scopes || !allowed(context)) {
                disable(context, key)
            }
        }

        @Synchronized
        internal fun disable(context: Context, key: String) {
            if (prefs(context).getString("owner", null) != key) return
            prefs(context).edit { clear() }
            WorkManager.getInstance(context).cancelUniqueWork(WORK)
            dismiss(context)
        }

        internal fun dismiss(context: Context) { manager(context).cancel(NOTICE) }

        private fun selected(context: Context, owner: Session, job: String) =
            SessionManager.get(context).account.value === owner && enabled(context, owner) &&
                prefs(context).getString("job", null) == job && allowed(context)

        // Serialize the opt-out and delivery check. A late response cannot repost after cancellation.
        @Synchronized
        private fun deliver(context: Context, owner: Session, job: String, page: Inbox) {
            if (!selected(context, owner, job)) return
            val settings = prefs(context)
            if (page.unreadCount == 0) dismiss(context)
            else if (page.hasNewUnread(settings.getStringSet("seen", emptySet()).orEmpty())) {
                if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) return
                val open = PendingIntent.getActivity(context, NOTICE,
                    Intent(context, MainActivity::class.java).setAction(OPEN_INBOX), PendingIntent.FLAG_IMMUTABLE)
                val notice = Notification.Builder(context, CHANNEL)
                    .setSmallIcon(R.drawable.ic_alert)
                    .setContentTitle("Callery")
                    .setContentText("Open Callery to see your notifications.")
                    .setContentIntent(open)
                    .setVisibility(Notification.VISIBILITY_PRIVATE)
                    .setAutoCancel(true)
                    .build()
                manager(context).notify(NOTICE, notice)
            }
            settings.edit { putStringSet("seen", page.noticeKeys()) }
        }
    }
}
