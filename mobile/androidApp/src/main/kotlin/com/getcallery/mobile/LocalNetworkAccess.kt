package com.getcallery.mobile

import android.Manifest.permission.ACCESS_LOCAL_NETWORK
import android.content.Intent
import android.content.pm.PackageManager.PERMISSION_GRANTED
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Wifi
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.LifecycleResumeEffect
import com.getcallery.mobile.ui.LineItem

@Composable
internal fun LocalNetworkAccess() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.CINNAMON_BUN) return

    val context = LocalContext.current
    var allowed by remember { mutableStateOf(context.checkSelfPermission(ACCESS_LOCAL_NETWORK) == PERMISSION_GRANTED) }
    var denied by rememberSaveable { mutableStateOf(false) }
    val request = rememberLauncherForActivityResult(RequestPermission()) { granted ->
        allowed = granted
        denied = !granted
    }
    LifecycleResumeEffect(context) {
        allowed = context.checkSelfPermission(ACCESS_LOCAL_NETWORK) == PERMISSION_GRANTED
        if (allowed) denied = false
        onPauseOrDispose {}
    }
    if (!allowed) {
        LineItem(Icons.Rounded.Wifi, "Allow local network access",
            "Required for a server or storage on your Wi-Fi or wired network.", onClick = {
                if (denied) {
                    val app = Uri.fromParts("package", context.packageName, null)
                    context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, app))
                } else request.launch(ACCESS_LOCAL_NETWORK)
            })
    }
}
