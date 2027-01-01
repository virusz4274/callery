package com.getcallery.mobile.sync

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class RecordingGrantTest {
    private val persisted = listOf(
        PersistedRecordingGrant("pending", 1, read = true, write = false),
        PersistedRecordingGrant("folder", 2, read = true, write = false),
        PersistedRecordingGrant("old-recording", 3, read = true, write = false),
        PersistedRecordingGrant("new-recording", 4, read = true, write = false),
        PersistedRecordingGrant("export", 5, read = true, write = true),
    )
    private val protected = setOf("pending", "folder")

    @Test
    fun keepsRecentlyBackedUpFilesAndReleasesOnlyEnoughOldGrants() {
        assertEquals(emptyList(), reclaimableGrants(persisted, setOf("new-selection"), protected, 6))
        assertEquals(listOf("old-recording"), reclaimableGrants(persisted, setOf("new-selection"), protected, 5))
        assertEquals(listOf("new-recording"), reclaimableGrants(persisted, setOf("old-recording", "new-selection"), protected, 5))
    }

    @Test
    fun refusesSelectionsThatWouldEvictPendingUploadsOrFolderAccess() {
        assertNull(reclaimableGrants(persisted, setOf("one", "two", "three"), protected, 5))
        assertEquals(emptyList(), reclaimableGrants(persisted, setOf("folder"), protected, 5))
    }
}
