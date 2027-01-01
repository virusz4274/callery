package com.getcallery.mobile

import android.graphics.Rect
import android.os.Build
import android.os.SystemClock
import android.view.MotionEvent
import android.view.accessibility.AccessibilityNodeInfo
import androidx.activity.compose.setContent
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.getcallery.mobile.ui.CalleryTheme
import com.getcallery.mobile.ui.PlayerControls
import java.io.File
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeFalse
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PlayerControlsTest {
    @Test
    fun tappingTheMiddleOfTheScrubberSeeksToTheTap() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        assumeFalse(File(context.noBackupFilesDir, "com.getcallery.mobile.session.v1").exists())
        val seeks = LinkedBlockingQueue<Long>()
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                activity.setContent {
                    CalleryTheme {
                        PlayerControls(0, 60_000, false, false, 1f, {}, { seeks.add(it) }, {})
                    }
                }
            }
            val automation = instrumentation.uiAutomation
            val deadline = SystemClock.uptimeMillis() + 5_000
            var slider: AccessibilityNodeInfo? = null
            while (slider == null && SystemClock.uptimeMillis() < deadline) {
                if (Build.VERSION.SDK_INT >= 34) automation.clearCache()
                slider = automation.rootInActiveWindow?.let(::seekBar)
                if (slider == null) SystemClock.sleep(40)
            }
            val bounds = Rect().apply { checkNotNull(slider).getBoundsInScreen(this) }
            val time = SystemClock.uptimeMillis()
            for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
                val touch = MotionEvent.obtain(time, SystemClock.uptimeMillis(), action, bounds.exactCenterX(), bounds.exactCenterY(), 0)
                try {
                    instrumentation.sendPointerSync(touch)
                } finally {
                    touch.recycle()
                }
            }
            val target = seeks.poll(5, TimeUnit.SECONDS) ?: error("The scrubber did not request a seek")
            assertTrue("Expected a seek near 30 seconds, got $target ms", target in 27_000L..33_000L)
        }
    }

    private fun seekBar(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        if (node.isVisibleToUser && node.className == "android.widget.SeekBar") return node
        for (index in 0 until node.childCount) {
            val child = node.getChild(index) ?: continue
            seekBar(child)?.let { return it }
        }
        return null
    }
}
