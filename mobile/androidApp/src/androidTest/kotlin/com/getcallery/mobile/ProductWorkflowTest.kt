package com.getcallery.mobile

import android.content.Intent
import android.graphics.Bitmap
import android.os.Bundle
import android.os.Build
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.getcallery.mobile.api.*
import com.getcallery.mobile.auth.CredentialVault
import com.getcallery.mobile.auth.Credentials
import com.getcallery.mobile.auth.SavedLogin
import com.getcallery.mobile.auth.SessionManager
import com.getcallery.mobile.ui.CalleryTheme
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.toByteArray
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeFalse
import org.junit.Test
import org.junit.runner.RunWith

/** All calls, people, text and account data in this workflow are synthetic. No live endpoints. */
@RunWith(AndroidJUnit4::class)
class ProductWorkflowTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val automation by lazy { instrumentation.uiAutomation }
    private val capture = InstrumentationRegistry.getArguments().getString("calleryScreenshots") == "true"
    private val origin = "https://example.invalid"
    private val names = listOf("Maya Chen", "Sam Rivera", "Avery Patel")
    private val date = "2026-12-18T10:24:00Z"
    private val profile = Me(
        User("synthetic-account", "Alex Morgan"),
        listOf("recordings:read", "recordings:edit", "recordings:transcribe", "recordings:upload",
            "recordings:download", "recordings:delete", "contacts:read", "contacts:sync", "account:settings", "notifications:manage",
            "archive:export"),
        storageUsed = 856_430_592.0, storageAllocation = 5_368_709_120.0,
        processing = Processing("manual", "gemini"), retention = "never",
        plan = Plan("Personal", "active", transcriptionUsed = 1824.0, transcriptionReserved = 0.0,
            transcriptionAllocation = 7200.0, storageAllowance = 5_368_709_120.0),
    )
    private val provider = Provider("gemini", "Gemini", 2.0, maximumAudioSeconds = 1800)
    private val preferences = Preferences("alex@example.invalid", "Alex", "Morgan", company = false,
        processing = ProcessOptions(false, "gemini"), retention = "never")
    private val people = names.mapIndexed { i, name ->
        DirectoryContact((i + 1).toString().padStart(24, '0'), name, listOf("+1 202 555 010$i"),
            company = "Example Workshop", totalRecordings = 1, lastRecordingAt = date)
    }
    private val recordings = people.mapIndexed { i, person ->
        Recording("call-$i", "sample-$i.wav", 4_521_330, date, 358.0 - i * 41,
            contactName = person.name, contactId = person.id, phoneNumber = person.phoneNumbers.first(),
            summary = "Maya will share the prototype on Friday. The team agreed to test the revised layout on Monday.",
            transcriptionStatus = "completed", tags = listOf("Design", "Follow up"),
            transcriptRevision = "a".repeat(64), transcript = listOf(
                TranscriptSegment(0, "When can we review the new layout?", "1", "Alex", 0.0, 3.0),
                TranscriptSegment(1, "I’ll send the prototype on Friday.", "2", "Maya", 4.0, 8.0),
            ))
    }
    private val starred = AtomicBoolean()
    private val filtered = AtomicBoolean()
    private val saved = AtomicBoolean()
    private val exportRequested = AtomicBoolean()
    private val unexpectedWrite = AtomicBoolean()
    private val workspace = TranscriptionWorkspace(
        listOf(BatchCall("import-1", "Maya Chen", "call-1.wav", 95.0, "2026-12-17"),
            BatchCall("import-2", "Sam Rivera", "call-2.wav", 218.0, "2026-12-17")),
        emptyList(), listOf(provider), 2, 0,
    )
    private inline fun <reified T> envelope(value: T) = """{"data":${Json.encodeToString(value)}}"""

    private fun client(): HttpClient {
        val engine = MockEngine { request ->
            assertEquals("example.invalid", request.url.host)
            val path = request.url.encodedPath.removePrefix("/api/v1/")
            if (request.method != HttpMethod.Get && path !in listOf("recordings/call-0/organize", "preferences", "exports")) {
                unexpectedWrite.set(true)
                return@MockEngine respond("{}", HttpStatusCode.Forbidden)
            }
            val response = when (path) {
                "me" -> envelope(if (saved.get()) profile.copy(user = profile.user.copy(name = "Avery Lane")) else profile)
                "preferences" -> {
                    if (request.method == HttpMethod.Post) {
                        val body = request.body.toByteArray().decodeToString()
                        assertTrue("\"firstName\":\"Avery\"" in body && "\"lastName\":\"Lane\"" in body)
                        assertTrue("storageSettings" !in body && "transcriptionSettings" !in body)
                        saved.set(true)
                    }
                    envelope(if (saved.get()) preferences.copy(firstName = "Avery", lastName = "Lane") else preferences)
                }
                "dashboard" -> envelope(Dashboard(3, 3, 0, 317))
                "providers" -> envelope(mapOf("providers" to listOf(provider)))
                "notifications" -> envelope(Inbox(listOf(Notice("one", "upload", "Recording saved",
                    "Your most recent upload is ready in Recordings.", true, date, "/recordings")), 0))
                "files" -> envelope(Folder(if (request.url.parameters["folder"] == "caller") {
                    listOf(FileNode("file", "sample-0.wav", "file", "call-0", "4.3 MiB", date))
                } else listOf(FileNode("caller", names.first(), "folder", lastModified = date))))
                "contacts" -> envelope(Directory(people, people.size, ContactSync(true, "connected", date, people.size)))
                "transcription/workspace" -> envelope(workspace)
                "exports" -> {
                    assertEquals(HttpMethod.Post, request.method)
                    assertEquals("{}", request.body.toByteArray().decodeToString())
                    assertTrue("Expected one confirmed export request", exportRequested.compareAndSet(false, true))
                    envelope(ExportReceipt(true, "0123456789abcdef01234567", emailAvailable = false))
                }
                "recordings/call-0/organize" -> {
                    assertEquals(HttpMethod.Post, request.method)
                    assertTrue("\"isStarred\":true" in request.body.toByteArray().decodeToString())
                    starred.set(true)
                    envelope(recordings.first().copy(isStarred = true))
                }
                "recordings/call-0" -> envelope(recordings.first().copy(isStarred = starred.get()))
                "recordings" -> {
                    val contact = request.url.parameters["contactId"]
                    if (contact == people.first().id) filtered.set(true)
                    val list = recordings.filter { contact == null || it.contactId == contact }
                        .map { it.copy(isStarred = it.id == "call-0" && starred.get(), transcript = null, summary = null) }
                    envelope(RecordingPage(list, 1, list.size))
                }
                else -> return@MockEngine respond("{}", HttpStatusCode.NotFound)
            }
            respond(response)
        }
        return HttpClient(engine) { followRedirects = false }
    }

    private fun find(node: AccessibilityNodeInfo, label: String): AccessibilityNodeInfo? {
        if (node.isVisibleToUser && (node.text?.toString() == label || node.contentDescription?.toString() == label)) return node
        for (index in 0 until node.childCount) {
            val child = node.getChild(index) ?: continue
            find(child, label)?.let { return it }
        }
        return null
    }

    // Compose often exposes a text child and places the click action on its parent.
    private fun await(label: String, click: Boolean = false) {
        val deadline = SystemClock.uptimeMillis() + 12_000
        while (SystemClock.uptimeMillis() < deadline) {
            // A dialog and the activity can briefly share cached nodes during a back transition.
            if (Build.VERSION.SDK_INT >= 34) automation.clearCache()
            val root = automation.rootInActiveWindow
            if (root?.packageName == context.packageName) {
                var target = find(root, label)
                if (!click && target != null) return
                while (target != null) {
                    if (target.isClickable && target.isEnabled && target.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
                        instrumentation.waitForIdleSync()
                        return
                    }
                    target = target.parent
                }
            }
            SystemClock.sleep(80)
        }
        throw AssertionError("No ${if (click) "clickable" else "visible"} element with label $label")
    }
    private fun tap(label: String) = await(label, click = true)

    private fun replaceText(old: String, next: String) {
        await(old)
        val field = checkNotNull(find(checkNotNull(automation.rootInActiveWindow), old))
        assertTrue("Expected an editable profile field", field.isEditable)
        assertTrue(field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, next)
        }))
        await(next)
    }

    // Opt-in on a clean emulator. Files stay in app-private cache.
    private fun screenshot(name: String) {
        if (!capture) return
        instrumentation.waitForIdleSync()
        SystemClock.sleep(400)
        assertEquals(context.packageName, automation.rootInActiveWindow?.packageName?.toString())
        val bitmap = checkNotNull(automation.takeScreenshot())
        try {
            File(context.cacheDir, "callery-test-$name.png").outputStream().use { stream ->
                assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream))
            }
        } finally { bitmap.recycle() }
    }

    @Test
    fun navigateReadOrganizeAndReviewWithoutStartingProcessing() {
        // The activity's own connection model must not resume a real session before setContent.
        assumeFalse(File(context.noBackupFilesDir, "com.getcallery.mobile.session.v1").exists())
        val vault = CredentialVault(context, "callery.test.${UUID.randomUUID()}")
        val http = client()
        var activity: MainActivity? = null
        var state: AccountState? = null
        try {
            vault.save(SavedLogin(origin, credentials = Credentials(profile, "synthetic")))
            val sessions = SessionManager(context, vault) { http }
            val session = runBlocking { checkNotNull(sessions.restore()) }
            val screen = instrumentation.startActivitySync(
                Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ) as MainActivity
            activity = screen
            instrumentation.runOnMainSync {
                val model = AccountState(context, session, sessions)
                state = model
                screen.setContent {
                    CalleryTheme { Surface(Modifier.fillMaxSize()) { AccountScreen(model, false) {} } }
                }
            }

            await(names.first())
            screenshot("home")
            tap("Set up automatic backup")
            await("Choose folder")
            screenshot("backup")
            tap("Choose folder")
            await("Enable automatic backup?")
            tap("Go back")
            tap("Back")
            tap("Notifications")
            await("Recording saved")
            screenshot("inbox")
            tap("Recording saved")
            await("Filters")
            await(names.first())
            screenshot("recordings")
            tap("Browse files")
            await("All files")
            tap(names.first())
            await("sample-0.wav")
            screenshot("files")
            tap("All files")
            tap("Back")
            await("Filters")
            tap(names.first())
            await("Summary")
            tap("Star")
            await("Remove star")
            assertTrue(starred.get())
            screenshot("detail")
            tap("Calls with Maya Chen")
            await("Reset filters")
            await("Matching calls  ·  1")
            assertTrue(filtered.get())
            tap("Reset filters")
            await("Recent calls  ·  3")
            tap("Transcribe")
            await("Choose calls")
            screenshot("transcription")
            tap("Choose calls")
            await("Select compatible calls")
            tap("Select compatible calls")
            await("Save draft")
            screenshot("draft")
            tap("Cancel")
            await("Choose calls")
            checkContacts()
            checkSettings()
            checkExport()
            assertTrue("Reviewing a draft must never request processing", !unexpectedWrite.get())
        } finally {
            instrumentation.runOnMainSync {
                state?.close()
                activity?.finish()
            }
            http.close()
            vault.clear()
        }
    }

    private fun checkContacts() {
        tap("Contacts")
        await("3 contacts")
        await(names.first())
        screenshot("contacts")
        tap(names.first())
        await("Call history  ·  1")
        await(people.first().phoneNumbers.first())
        screenshot("contact")
        filtered.set(false)
        tap("Search this person’s calls")
        await("Matching calls  ·  1")
        assertTrue(filtered.get())
    }

    private fun checkSettings() {
        tap("Settings")
        await("Alex Morgan")
        screenshot("settings")
        tap("Plan & usage")
        await("Weighted transcription time")
        screenshot("usage")
        tap("Back")
        tap("Alex Morgan")
        await("Save changes")
        screenshot("profile")
        replaceText("Alex", "Avery")
        replaceText("Morgan", "Lane")
        tap("Save changes")
        val deadline = SystemClock.uptimeMillis() + 5_000
        while (!saved.get() && SystemClock.uptimeMillis() < deadline) SystemClock.sleep(80)
        assertTrue("Expected the submitted profile update", saved.get())
        await("Changes saved")
        tap("Back")
        tap("Transcription settings")
        await("Automatic transcription")
        await("Gemini")
        tap("Automatic transcription")
        await("Keep audio only")
        screenshot("processing")
        tap("Save changes")
        await("Allow automatic transcription?")
        tap("Go back")
        tap("Back")
        tap("Retention")
        await("Keep forever")
        screenshot("retention")
        tap("Delete after 3 months")
        tap("Save changes")
        await("Delete after 3 months?")
        tap("Go back")
        tap("Back")
        await("Transcription settings")
    }

    private fun checkExport() {
        tap("Request data export")
        tap("Request export")
        await("Request data export?")
        assertTrue("Export should wait for confirmation", !exportRequested.get())
        tap("Request export")
        await("Export request accepted")
        await("Email is unavailable on this instance. Check the export page in your browser for status and downloads.")
        await("Open export page in browser")
        assertTrue(exportRequested.get())
    }
}
