package com.getcallery.mobile

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.IBinder
import android.os.Looper
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@androidx.annotation.OptIn(UnstableApi::class)
@RunWith(AndroidJUnit4::class)
class PlaybackServiceTest {
    @Test
    fun localBindingAndSystemControllerShareOneTransportOnlySession() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val component = ComponentName(context, PlaybackService::class.java)
        val connected = CountDownLatch(1)
        lateinit var service: PlaybackService
        val connection = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, binder: IBinder) {
                service = (binder as PlaybackService.LocalBinder).service
                connected.countDown()
            }
            override fun onServiceDisconnected(name: ComponentName) = Unit
        }
        val intent = Intent(PlaybackService.LOCAL).setComponent(component)
        assertTrue(context.bindService(intent, connection, Context.BIND_AUTO_CREATE))
        try {
            assertTrue(connected.await(10, TimeUnit.SECONDS))
            val controller = MediaController.Builder(context, SessionToken(context, component))
                .setApplicationLooper(Looper.getMainLooper()).buildAsync()
            try {
                val transport = controller.get(10, TimeUnit.SECONDS)
                instrumentation.runOnMainSync {
                    assertTrue(service.getSessions().size == 1)
                    assertTrue(transport.isCommandAvailable(Player.COMMAND_PLAY_PAUSE))
                    assertFalse(transport.isCommandAvailable(Player.COMMAND_SET_MEDIA_ITEM))
                    assertFalse(transport.isCommandAvailable(Player.COMMAND_CHANGE_MEDIA_ITEMS))
                }
            } finally {
                instrumentation.runOnMainSync { MediaController.releaseFuture(controller) }
            }
        } finally {
            context.unbindService(connection)
        }
    }
}
