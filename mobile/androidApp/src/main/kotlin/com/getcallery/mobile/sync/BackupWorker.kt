package com.getcallery.mobile.sync

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.getcallery.mobile.auth.SessionManager
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val ACCOUNT = "account"
private const val UPLOAD = "upload"
private const val UNMETERED = "unmetered"

internal class BackupJobs(context: Context, private val account: String) {
    private val manager = WorkManager.getInstance(context)
    private val prefix = "callery.backup.$account"

    fun schedule() {
        val periodic = PeriodicWorkRequestBuilder<BackupWorker>(15, TimeUnit.MINUTES)
            .setInputData(workDataOf(ACCOUNT to account))
            .setInitialDelay(15, TimeUnit.MINUTES)
            .build()
        manager.enqueueUniquePeriodicWork("$prefix.periodic", ExistingPeriodicWorkPolicy.KEEP, periodic)
        scan()
    }

    fun scan() = enqueue("scan", ExistingWorkPolicy.APPEND_OR_REPLACE)
    fun checkAgain() = enqueue("check", ExistingWorkPolicy.APPEND_OR_REPLACE, STABILITY_DELAY_MS)
    fun retry(delay: Long) = enqueue("retry", ExistingWorkPolicy.REPLACE, delay)
    fun upload(unmetered: Boolean) = enqueue(UPLOAD, ExistingWorkPolicy.APPEND_OR_REPLACE, unmetered = unmetered)

    private fun enqueue(name: String, policy: ExistingWorkPolicy, delay: Long = 0, unmetered: Boolean? = null) {
        val work = OneTimeWorkRequestBuilder<BackupWorker>()
            .setInputData(workDataOf(ACCOUNT to account, UPLOAD to (name == UPLOAD), UNMETERED to (unmetered == true)))
            .setInitialDelay(delay, TimeUnit.MILLISECONDS)
        if (unmetered != null) {
            val network = if (unmetered) NetworkType.UNMETERED else NetworkType.CONNECTED
            work.setConstraints(Constraints.Builder().setRequiredNetworkType(network).build())
        }
        manager.enqueueUniqueWork("$prefix.$name", policy, work.build())
    }

    fun cancelTransfers() {
        manager.cancelUniqueWork("$prefix.$UPLOAD")
        manager.cancelUniqueWork("$prefix.retry")
    }

    fun cancelAll() {
        cancelTransfers()
        for (name in listOf("periodic", "scan", "check")) manager.cancelUniqueWork("$prefix.$name")
    }
}

class BackupWorker(context: Context, parameters: WorkerParameters) : CoroutineWorker(context, parameters) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val account = inputData.getString(ACCOUNT) ?: return@withContext Result.failure()
        try {
            val current = SessionManager.get(applicationContext).restore()
            if (current?.key != account || "recordings:upload" !in current.scopes) return@withContext Result.success()
            val backup = BackupManager(applicationContext, account)
            if (inputData.getBoolean(UPLOAD, false)) backup.transfer(inputData.getBoolean(UNMETERED, true))
            else backup.discover()
            Result.success()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // A later scan also recovers interrupted rows. Do not put exception
            // details in WorkManager output: they may contain a URI or a token.
            Result.retry()
        }
    }
}
