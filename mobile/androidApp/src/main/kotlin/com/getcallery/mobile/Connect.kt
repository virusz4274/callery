package com.getcallery.mobile

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowForward
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.getcallery.mobile.ui.*

internal const val CLOUD_ORIGIN = "https://app.getcallery.com"

@Composable
internal fun Connect(reconnect: String?, busy: Boolean, error: String?, login: (String, String?) -> Unit) {
    var custom by rememberSaveable(reconnect) { mutableStateOf(reconnect != null && reconnect != CLOUD_ORIGIN) }
    var address by rememberSaveable(reconnect) { mutableStateOf(reconnect ?: "") }
    var useToken by rememberSaveable { mutableStateOf(false) }
    var token by remember { mutableStateOf("") }
    val origin = if (custom) address.trim() else CLOUD_ORIGIN
    val shape = RoundedCornerShape(16.dp)
    Column(Modifier.safeDrawingPadding().imePadding().verticalScroll(rememberScrollState())
        .padding(horizontal = 26.dp, vertical = 22.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Column(Modifier.widthIn(max = 480.dp).fillMaxWidth()) {
            Image(painterResource(R.drawable.wordmark), "Callery", Modifier.width(122.dp).height(34.dp))
            Box(Modifier.fillMaxWidth().height(if (custom || useToken) 146.dp else 244.dp),
                contentAlignment = Alignment.Center) {
                VoiceMark(Modifier.fillMaxWidth().height(150.dp))
                Image(painterResource(R.drawable.ic_callery), null, Modifier.size(100.dp))
            }
            Text(if (reconnect == null) "Your call library" else "Reconnect to Callery",
                fontSize = 33.sp, lineHeight = 39.sp, fontWeight = FontWeight.Bold, letterSpacing = (-1).sp)
            Spacer(Modifier.height(9.dp))
            Text(if (reconnect == null) "Find a conversation, listen back and keep new recordings backed up."
                else "Backup is waiting. Sign in to the same account to resume your queue.",
                color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyLarge)
            Spacer(Modifier.height(26.dp))
            Surface(shape = shape, color = colors.surfaceVariant) {
                Row(Modifier.fillMaxWidth().padding(start = 14.dp, end = 5.dp, top = 6.dp, bottom = 6.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Icon(if (custom) Icons.Rounded.Dns else Icons.Rounded.CloudQueue, null, tint = colors.primary)
                    Column(Modifier.weight(1f).padding(horizontal = 12.dp)) {
                        Text(if (custom) "Self-hosted" else "Callery Cloud", fontWeight = FontWeight.SemiBold)
                        if (!custom) Caption(CLOUD_ORIGIN.removePrefix("https://"))
                    }
                    TextButton({ custom = !custom; token = "" }, enabled = !busy) {
                        Text(if (custom) "Use cloud" else "Change")
                    }
                }
            }
            if (custom) {
                OutlinedTextField(address, { address = it; token = "" },
                    modifier = Modifier.fillMaxWidth().padding(top = 12.dp), singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                    label = { Text("Server address") }, placeholder = { Text("https://callery.example.com") }, shape = shape)
                LocalNetworkAccess()
            }
            if (useToken) OutlinedTextField(token, { token = it }, singleLine = true,
                modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                label = { Text("API token") }, shape = shape)
            error?.let { Text(it, color = colors.error, modifier = Modifier.padding(top = 12.dp)) }
            Button({ login(origin, if (useToken) token else null); token = "" },
                modifier = Modifier.fillMaxWidth().padding(top = 18.dp).heightIn(min = 54.dp),
                shape = shape, enabled = !busy && origin.isNotBlank() && (!useToken || token.isNotBlank())) {
                if (busy) CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                else {
                    Text(if (useToken) "Connect" else "Sign in with browser", fontSize = 16.sp)
                    Spacer(Modifier.width(10.dp))
                    Icon(Icons.AutoMirrored.Rounded.ArrowForward, null, Modifier.size(20.dp))
                }
            }
            TextButton({ useToken = !useToken; token = "" },
                modifier = Modifier.align(Alignment.CenterHorizontally).padding(top = 6.dp), enabled = !busy) {
                Text(if (useToken) "Use browser sign-in" else "Use an API token")
            }
        }
    }
}
