package com.getcallery.mobile

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import com.getcallery.mobile.api.*
import com.getcallery.mobile.ui.*
import kotlinx.coroutines.CancellationException

internal fun AccountState.openWebExport(context: Context, exportId: String? = null) {
    val url = session.origin.toUri().buildUpon().appendPath("settings").appendQueryParameter("tab", "export")
    exportId?.takeIf { it.matches(Regex("[a-fA-F0-9]{24}")) }?.let { url.appendQueryParameter("exportId", it) }
    try { context.startActivity(Intent(Intent.ACTION_VIEW, url.build()).addCategory(Intent.CATEGORY_BROWSABLE)) }
    catch (_: ActivityNotFoundException) { messages.tryEmit("Open Settings → Export at ${session.origin} in a browser.") }
}

@Composable
internal fun ExportScreen(model: AccountState) {
    val context = LocalContext.current
    var confirm by rememberSaveable { mutableStateOf(false) }
    var submitting by remember { mutableStateOf(false) }
    var accepted by rememberSaveable { mutableStateOf(false) }
    var exportId by rememberSaveable { mutableStateOf<String?>(null) }
    var emailAvailable by rememberSaveable { mutableStateOf<Boolean?>(null) }
    var cached by rememberSaveable { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 22.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (accepted) {
            Text("Export request accepted", style = MaterialTheme.typography.titleMedium)
            Caption(when {
                cached -> "An export already exists. Open the export page to check its status or download it."
                emailAvailable == true -> "Callery will email a link when the archive is ready. You can also check its status in your browser."
                emailAvailable == false -> "Email is unavailable on this instance. Check the export page in your browser for status and downloads."
                else -> "Check the export page in your browser. If email is configured, Callery will send a link when the archive is ready."
            })
        } else {
            Caption("Request an archive of your recordings, transcripts, metadata and an offline viewer. Callery prepares the archive in the background.")
        }
        Button({ confirm = true }, enabled = !submitting) {
            Text(when {
                submitting -> "Requesting…"
                accepted -> "Request another export"
                else -> "Request export"
            })
        }
        error?.let { Text(it, color = colors.error) }
        OutlinedButton({ model.openWebExport(context, exportId) }) { Text("Open export page in browser") }
        Caption("Sign in with the same account on ${model.session.origin}. The export page provides fresh download links while the archive is available.")
    }

    if (confirm) Confirm("Request data export?",
        "The archive contains your full recording library, including private conversations. Store it somewhere safe after downloading.",
        "Request export", { confirm = false }) {
        confirm = false
        submitting = true
        error = null
        model.run {
            try {
                val receipt = model.api.requestExport()
                exportId = receipt.jobId
                emailAvailable = receipt.emailAvailable
                cached = receipt.cached
                accepted = true
                model.messages.tryEmit("Export request accepted.")
            } catch (e: ApiException) {
                if (e.status == 401) throw e
                error = if (e.code == "export_unavailable") "An export can’t be started now. Open the export page to check the current archive and retry options."
                    else "Couldn’t confirm the request. Check the export page before trying again."
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { error = "Couldn’t confirm the request. Check the export page before trying again." }
            finally { submitting = false }
        }
    }
}
