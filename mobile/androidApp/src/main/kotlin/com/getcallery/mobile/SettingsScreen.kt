package com.getcallery.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Logout
import androidx.compose.ui.platform.LocalContext
import androidx.core.net.toUri
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.getcallery.mobile.api.*
import com.getcallery.mobile.sync.*
import com.getcallery.mobile.ui.*
import kotlin.math.ceil

@Composable
internal fun SettingsScreen(model: AccountState, status: BackupStatus) {
    val me = model.me
    val context = LocalContext.current
    var confirm by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 28.dp)) {
        Heading("Settings")
        LineItem(Icons.Rounded.AccountCircle, me.user.name.ifBlank { "My account" }, "Profile  ·  ${model.session.origin}",
            { model.navigate(Tab.Profile, true) })
        LineItem(Icons.Rounded.PieChart, if (me.plan != null) "Plan & usage" else "Storage & usage",
            listOfNotNull(me.plan?.name, "${sizeLabel(me.storageUsed.toLong())} used").joinToString("  ·  "),
            { model.navigate(Tab.Plan, true) })
        HorizontalDivider(color = colors.outlineVariant)
        Label("Recordings")
        LineItem(Icons.Rounded.CloudUpload, "Backup", if (status.paused) "Paused" else status.folder ?: "No folder selected",
            { model.navigate(Tab.Backup, true) })
        LineItem(Icons.Rounded.GraphicEq, "Transcription settings",
            listOfNotNull(me.processing.mode.replaceFirstChar { it.uppercase() }, me.processing.provider).joinToString("  ·  "),
            { model.navigate(Tab.Processing, true) })
        LineItem(Icons.Rounded.History, "Retention", me.retention?.let(::retentionLabel), { model.navigate(Tab.Retention, true) })
        LineItem(Icons.Rounded.Contacts, "Google Contacts", "Connect, sync or disconnect", { model.navigate(Tab.Contacts) })
        LineItem(Icons.Rounded.FolderZip, "Request data export", "Prepare your full library for download in a browser", { model.navigate(Tab.Export, true) })
        HorizontalDivider(color = colors.outlineVariant)
        Label("Activity")
        LineItem(Icons.Rounded.Notifications, "Notifications", "${model.unread} unread", { model.navigate(Tab.Inbox, true) })
        LineItem(Icons.Rounded.NotificationsActive, "Notifications & email", "Device alerts and activity digest", { model.navigate(Tab.Alerts, true) })
        LineItem(Icons.Rounded.Schedule, "Time zone", "Dates use your device’s time zone, ${java.time.ZoneId.systemDefault().id}.")
        HorizontalDivider(color = colors.outlineVariant)
        Label("Account access")
        if (model.session.origin != CLOUD_ORIGIN) LocalNetworkAccess()
        LineItem(Icons.Rounded.VerifiedUser, "Review permissions", "Keep your backup queue when granting new access.",
            { model.reviewPermissions(context) })
        LineItem(Icons.Rounded.Extension, "Integrations", "API tokens, connected apps and webhooks", { model.openApproval(context, "integrations") })
        LineItem(Icons.Rounded.Password, "Change password", "Verify your identity to continue", { model.openApproval(context, "password") })
        LineItem(Icons.Rounded.PersonRemove, "Close account", "Requires a fresh sign-in and confirmation", { model.openApproval(context, "close") })
        LineItem(Icons.AutoMirrored.Rounded.Logout, if (model.signingOut) "Signing out…" else "Sign out",
            "Clear saved data on this device", { if (!model.signingOut) confirm = true })
    }
    if (confirm) Confirm("Sign out?", "This stops backup, drops queued uploads and clears cached data for this account. Original files and uploaded calls stay where they are.",
        "Sign out", { confirm = false }) { confirm = false; model.signOut() }
}


internal fun AccountState.openApproval(context: android.content.Context, section: String) {
    val google = section == "google-contacts"
    require(google || section in listOf("password", "close", "integrations"))
    val url = session.origin.toUri().buildUpon().appendPath("oauth")
        .appendPath(if (google) section else "account").appendQueryParameter("account", me.user.id)
    if (!google) url.appendQueryParameter("section", section)
    try { context.startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, url.build())) }
    catch (_: android.content.ActivityNotFoundException) { messages.tryEmit("A browser is required to verify your identity.") }
}

@Composable
internal fun UsageScreen(model: AccountState) {
    val me = model.me
    val plan = me.plan
    val storage = plan?.storageAllowance ?: me.storageAllocation
    val storageUsed = sizeLabel(me.storageUsed.toLong())
    val storageLimit = sizeLabel(ceil(storage).toLong())
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 28.dp)) {
        Surface(Modifier.fillMaxWidth().padding(horizontal = 18.dp), shape = cardShape, color = colors.surfaceVariant) {
            Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                if (plan != null) {
                    val state = when (plan.status) {
                        "trial" -> "Trial"
                        "expired" -> "Expired"
                        "ending" -> "Ends this period"
                        "active" -> "Active"
                        else -> "Needs attention"
                    }
                    Text("${plan.name}  ·  $state", fontWeight = FontWeight.Bold, fontSize = 20.sp)
                    plan.accessUntil?.let { Caption("Access until ${dateLabel(it)}") }
                }
                Text("Storage", fontWeight = FontWeight.Medium)
                if (!me.storageUnlimited && storage > 0) LinearProgressIndicator(
                    progress = { (me.storageUsed / storage).toFloat().coerceIn(0f, 1f) }, modifier = Modifier.fillMaxWidth())
                Caption(if (me.storageUnlimited) "$storageUsed used  ·  Unlimited" else "$storageUsed of $storageLimit used")
                if (plan != null) {
                    Text("Weighted transcription time", fontWeight = FontWeight.Medium)
                    Caption("${clockLabel(plan.transcriptionUsed.toLong())} of ${clockLabel(plan.transcriptionAllocation.toLong())} used" +
                        if (plan.transcriptionReserved > 0) "  ·  ${clockLabel(plan.transcriptionReserved.toLong())} reserved" else "")
                    Caption("Subscription changes are managed on the Callery website.")
                }
                if (model.accountError) Text("Couldn’t update usage. Showing saved information.", color = colors.error)
                TextButton(model::refreshAccount, enabled = !model.refreshing) {
                    Icon(Icons.Rounded.Refresh, null, Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(if (model.refreshing) "Refreshing…" else if (plan == null) "Refresh usage" else "Refresh subscription status")
                }
            }
        }

        model.dashboard?.let {
            LineItem(Icons.Rounded.GraphicEq, "Recordings", "${it.totalRecordings} calls  ·  ${it.newThisMonth} this month")
            LineItem(Icons.Rounded.ContactPhone, "Unknown callers", it.unknownCallers.toString())
        }
    }
}
