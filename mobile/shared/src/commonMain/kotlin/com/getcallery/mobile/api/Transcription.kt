package com.getcallery.mobile.api

import io.ktor.client.request.parameter
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*
import kotlin.math.ceil
import kotlin.uuid.Uuid

@Serializable
data class BatchCall(
    val id: String, val displayName: String, val fileName: String, val duration: Double,
    val dateKey: String? = null, val fileSize: Long? = null,
    val status: String? = null, val jobState: String? = null,
    val providerWeights: Map<String, Double>? = null,
    val processingStatus: ProcessingStatus? = null, val processingProgress: ProcessingProgress? = null,
) {
    fun supports(provider: Provider): Boolean =
        providerWeights?.containsKey(provider.id) ?: (provider.maximumAudioSeconds?.let { duration <= it } != false)
    val failed get() = jobState == "failed" || jobState == "needs_review"
    val uncertain get() = processingStatus?.providerOutcome == "unknown" ||
        (jobState == "needs_review" && processingStatus == null)
    val administratorRequired get() = processingStatus?.code != "provider_configuration" &&
        processingStatus?.retryAction in listOf("none", "contact_admin")
}

@Serializable
data class BatchPolicy(val provider: String, val model: String)

@Serializable
data class TranscriptionBatch(
    val id: String, val name: String, val provider: String, val status: String,
    val recordingIds: List<String>, val recordings: List<BatchCall>,
    val completedCount: Int, val failedCount: Int,
    val dateKey: String? = null, val model: String? = null, val requiredPolicy: BatchPolicy? = null,
) {
    val missing get() = recordingIds - recordings.map { it.id }.toSet()
    val failures get() = recordings.filter { it.failed }
    // A pause stops new submissions. Calls already accepted by a provider can still finish.
    val awaitsProgress get() = status == "running" || (status in listOf("paused", "needs_review") &&
        recordings.any { it.jobState == "submitted" || it.jobState == "running" })
    val unfinished get() = recordings.filterNot { (it.jobState ?: it.status) == "completed" }
    val audioForReview get() = unfinished.filterNot {
        it.processingStatus?.retryAction == "resume_enrichment" && it.processingStatus.stage != "transcription"
    }
}

@Serializable
data class TranscriptionWorkspace(
    val waiting: List<BatchCall>, val batches: List<TranscriptionBatch>, val providers: List<Provider>,
    val waitingTotal: Int, val batchesTotal: Int,
    val waitingNextCursor: String? = null, val batchesNextCursor: String? = null,
)

fun List<BatchCall>.weightedSeconds(provider: Provider): Double =
    sumOf { it.providerWeights?.get(provider.id) ?: ceil(ceil(it.duration.coerceAtLeast(0.0) / 15.0) * 15 * provider.multiplier) }

suspend fun CalleryApi.transcriptionWorkspace(previous: TranscriptionWorkspace? = null, moreBatches: Boolean = false): TranscriptionWorkspace {
    val page = get<TranscriptionWorkspace>("transcription/workspace") {
        if (previous != null) {
            parameter("waitingAfter", if (moreBatches) "end" else previous.waitingNextCursor ?: "end")
            parameter("batchesAfter", if (moreBatches) previous.batchesNextCursor ?: "end" else "end")
        }
    }
    if (previous == null) return page
    // Earlier pages carry per-file quotes. Never submit a new multiplier against an old estimate.
    if (previous.providers.associateBy { it.id } != page.providers.associateBy { it.id }) {
        throw ApiException(409, "workspace_changed")
    }
    return page.copy(
        waiting = (previous.waiting + page.waiting).distinctBy { it.id },
        batches = (previous.batches + page.batches).distinctBy { it.id },
        waitingNextCursor = if (moreBatches) previous.waitingNextCursor else page.waitingNextCursor,
        batchesNextCursor = if (moreBatches) page.batchesNextCursor else previous.batchesNextCursor,
    )
}

@Serializable
private class CallProgress(
    val id: String, val status: String, val jobState: String? = null,
    val processingStatus: ProcessingStatus? = null, val processingProgress: ProcessingProgress? = null,
)

@Serializable
private class BatchProgress(
    val id: String, val status: String, val completedCount: Int, val failedCount: Int, val recordings: List<CallProgress>,
)

@Serializable
private class ProgressPage(val batches: List<BatchProgress>)

suspend fun CalleryApi.refreshProgress(workspace: TranscriptionWorkspace): TranscriptionWorkspace {
    val running = workspace.batches.filter { it.awaitsProgress }.map { it.id }
    val updates = running.chunked(10).flatMap { ids ->
        get<ProgressPage>("transcription/progress") { ids.forEach { parameter("id", it) } }.batches
    }.associateBy { it.id }
    if (running.any { it !in updates }) throw ApiException(409, "workspace_changed")
    return workspace.copy(batches = workspace.batches.map { batch ->
        val update = updates[batch.id] ?: return@map batch
        val members = update.recordings.associateBy { it.id }
        batch.copy(status = update.status, completedCount = update.completedCount, failedCount = update.failedCount,
            recordings = batch.recordings.mapNotNull { row ->
                members[row.id]?.let { row.copy(status = it.status, jobState = it.jobState,
                    processingStatus = it.processingStatus, processingProgress = it.processingProgress) }
            })
    })
}

@Serializable
private class HeldImport(val importId: String, val mode: String)

suspend fun CalleryApi.createHeldImport(): String {
    val result = post<HeldImport>("transcription/imports") { jsonBody(buildJsonObject {}) }
    if (result.mode != "held" || runCatching { Uuid.parse(result.importId) }.isFailure) {
        throw ApiException(409, "import_hold_mismatch")
    }
    return result.importId
}

private const val BATCHES = "transcription/batches"

suspend fun CalleryApi.saveDraft(name: String, calls: List<BatchCall>, provider: Provider, editing: String? = null) {
    require(calls.size in 1..1000 && calls.all { it.dateKey == calls.first().dateKey })
    require(calls.map { it.id }.distinct().size == calls.size)
    require(calls.all { it.supports(provider) })
    val path = if (editing == null) BATCHES else "$BATCHES/${pathId(editing)}"
    post<JsonObject>(path) {
        jsonBody(buildJsonObject {
            if (editing != null) put("action", "edit")
            if (name.isNotBlank()) put("name", name.trim())
            put("provider", provider.id)
            put("reviewedMultiplier", provider.multiplier)
            put("recordingIds", json.encodeToJsonElement(calls.map { it.id }))
        })
    }
}

enum class BatchChange { Pause, Remove, ExcludeDeleted, AdoptPolicy }

suspend fun CalleryApi.changeBatch(batch: TranscriptionBatch, change: BatchChange) {
    post<JsonObject>("$BATCHES/${pathId(batch.id)}") {
        jsonBody(buildJsonObject {
            when (change) {
                BatchChange.Pause -> put("action", "pause")
                BatchChange.Remove -> put("action", "remove")
                BatchChange.ExcludeDeleted -> {
                    put("action", "exclude_deleted")
                    put("recordingIds", json.encodeToJsonElement(batch.missing))
                }
                BatchChange.AdoptPolicy -> {
                    val policy = requireNotNull(batch.requiredPolicy)
                    put("action", "adopt_policy")
                    put("provider", policy.provider)
                    put("model", policy.model)
                }
            }
        })
    }
}

enum class ProcessingAction(val expectedStatus: String) {
    Start("draft"), Resume("paused"), Retry("needs_review")
}

/** Only the final confirmation can submit audio. Approval is bound to the reviewed snapshot. */
suspend fun CalleryApi.approveBatch(batch: TranscriptionBatch, action: ProcessingAction, provider: Provider, acknowledgeUnknown: Boolean) {
    require(batch.provider == provider.id && action.expectedStatus == batch.status && batch.missing.isEmpty())
    val ids = if (action == ProcessingAction.Retry) {
        require(batch.failures.none { it.administratorRequired })
        require(acknowledgeUnknown || batch.failures.none { it.uncertain })
        batch.failures.map { it.id }
    } else batch.recordingIds
    require(ids.isNotEmpty())
    post<JsonObject>("$BATCHES/${pathId(batch.id)}") {
        jsonBody(buildJsonObject {
            put("action", action.name.lowercase())
            put("provider", batch.provider)
            put("model", requireNotNull(batch.model))
            put("reviewedMultiplier", provider.multiplier)
            put("recordingIds", json.encodeToJsonElement(ids))
            put("approveProcessing", true)
            if (acknowledgeUnknown) put("acknowledgeProviderOutcome", true)
        })
    }
}

@Serializable
data class IndexingScope(
    val archiveState: String, val tags: List<String> = emptyList(), val isStarred: Boolean? = null,
    val contactId: String? = null, val startDate: String? = null, val endDate: String? = null,
)

@Serializable
data class IndexingStatus(
    val available: Int, val queued: Int, val running: Int, val needsReview: Int, val ready: Boolean, val batchSize: Int,
)

@Serializable
private class IndexingResponse(val status: IndexingStatus)

@Serializable
data class IndexingReceipt(val queued: Int, val needsReview: Int, val alreadyReady: Int)

suspend fun CalleryApi.indexingStatus(scope: IndexingScope): IndexingStatus =
    post<IndexingResponse>("transcription/indexing") {
        jsonBody(buildJsonObject { put("scope", json.encodeToJsonElement(scope)) })
    }.status

suspend fun CalleryApi.approveIndexing(scope: IndexingScope, maximum: Int): IndexingReceipt {
    require(maximum in 1..100)
    return post("transcription/indexing") {
        jsonBody(buildJsonObject {
            put("scope", json.encodeToJsonElement(scope))
            put("approvedMaximum", maximum)
            put("approveProcessing", true)
        })
    }
}
