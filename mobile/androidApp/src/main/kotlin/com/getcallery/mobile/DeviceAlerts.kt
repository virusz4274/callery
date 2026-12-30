package com.getcallery.mobile

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Notifications
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleResumeEffect
import com.getcallery.mobile.api.inbox
import com.getcallery.mobile.ui.Caption
import com.getcallery.mobile.ui.LineItem

@Composable
internal fun DeviceAlerts(model: AccountState) {
    val activity = LocalContext.current
    val app = activity.applicationContext
    val session = model.session
    val access = "notifications:manage" in model.me.scopes && "notifications:manage" in session.scopes
    var busy by remember { mutableStateOf(false) }
    var allowed by remember { mutableStateOf(AlertWorker.allowed(app)) }
    var subscribed by remember { mutableStateOf(AlertWorker.enabled(app, session)) }
    var denied by remember { mutableStateOf(false) }

    LifecycleResumeEffect(session) {
        AlertWorker.reconcile(app, session)
        allowed = AlertWorker.allowed(app)
        subscribed = AlertWorker.enabled(app, session)
        if (allowed) denied = false
        onPauseOrDispose {}
    }
    fun enable() {
        allowed = AlertWorker.allowed(app)
        if (!allowed) {
            denied = true
            return
        }
        busy = true
        model.run {
            try {
                val baseline = model.api.inbox()
                if (!model.signingOut) {
                    AlertWorker.enable(app, session, baseline)
                    model.unread = baseline.unreadCount
                    subscribed = true
                }
            } finally { busy = false }
        }
    }
    val request = rememberLauncherForActivityResult(RequestPermission()) { granted ->
        if (granted) enable() else denied = true
    }
    LineItem(Icons.Rounded.Notifications, "Alerts on this device",
        if (!access) "Reconnect with notification access to receive alerts."
        else "Check for new notifications about every 15 minutes. Android may delay checks.") {
        Switch(subscribed, { on ->
            when {
                !on -> {
                    AlertWorker.disable(app, session.key)
                    subscribed = false
                }
                Build.VERSION.SDK_INT >= 33 && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED -> request.launch(Manifest.permission.POST_NOTIFICATIONS)
                else -> enable()
            }
        }, enabled = access && !busy && !model.signingOut)
    }
    if (access) {
        Caption("Alerts hide names, call details and message text.", Modifier.padding(horizontal = 22.dp))
        if (!allowed && (denied || Build.VERSION.SDK_INT < 33)) {
            TextButton({
                val settings = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, app.packageName)
                try { activity.startActivity(settings) }
                catch (_: ActivityNotFoundException) { model.messages.tryEmit("Open your device settings to allow Callery notifications.") }
            }, Modifier.padding(start = 14.dp)) { Text("Open Android notification settings") }
        }
    }
}
