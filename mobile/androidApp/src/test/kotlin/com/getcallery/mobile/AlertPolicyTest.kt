package com.getcallery.mobile

import com.getcallery.mobile.api.Inbox
import com.getcallery.mobile.api.Notice
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AlertPolicyTest {
    private fun notice(id: String, read: Boolean = false) =
        Notice(id, "info", "Synthetic notice", "Sample body", read, "2026-01-01T10:00:00Z")

    @Test
    fun baselineAndAlreadyReadUpdatesDoNotGenerateAnAlert() {
        val existing = notice("older")
        val before = Inbox(listOf(existing), 1)
        val keys = before.noticeKeys()
        assertFalse(keys.contains(existing.id))
        assertFalse(before.hasNewUnread(keys))
        assertFalse(Inbox(listOf(notice("new", read = true), existing), 1).hasNewUnread(keys))
        assertFalse(Inbox(emptyList(), 0).hasNewUnread(keys))
    }

    @Test
    fun newUnreadNoticesAreDetectedOnceEvenWhenTheTotalCountIsUnchanged() {
        val before = Inbox(listOf(notice("older")), 1)
        val after = Inbox(listOf(notice("new"), notice("older", read = true)), 1)
        assertTrue(after.hasNewUnread(before.noticeKeys()))
        assertFalse(after.hasNewUnread(after.noticeKeys()))
    }
}
