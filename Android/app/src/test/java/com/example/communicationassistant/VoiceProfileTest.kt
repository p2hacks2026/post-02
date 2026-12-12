package com.example.communicationassistant

import org.junit.Assert.assertEquals
import org.junit.Test

class VoiceProfileTest {
    @Test
    fun parsesAndDeduplicatesVoiceProfileSafely() {
        assertEquals(emptyList<String>(), parseVoiceProfile(null))
        assertEquals(emptyList<String>(), parseVoiceProfile("not-json"))
        assertEquals(
            listOf("id-1", "id-2"),
            parseVoiceProfile("""["id-1", "", "id-2", "id-1"]"""),
        )
    }

    @Test
    fun mergesVoiceProfilesAndTrimsOldestBeyondLimit() {
        assertEquals(
            """["id-1","id-2"]""",
            mergeVoiceProfiles(null, """["id-1","id-2"]"""),
        )
        assertEquals(
            """["id-1","id-2","id-3"]""",
            mergeVoiceProfiles("""["id-1","id-2"]""", """["id-2","id-3"]"""),
        )
        assertEquals(
            """["id-2","id-3","id-4"]""",
            mergeVoiceProfiles("""["id-1","id-2"]""", """["id-3","id-4"]""", maxIdentifiers = 3),
        )
    }
}
