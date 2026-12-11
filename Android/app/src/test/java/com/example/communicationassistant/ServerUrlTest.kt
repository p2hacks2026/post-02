package com.example.communicationassistant

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ServerUrlTest {
    @Test
    fun acceptsHttpAndHttpsUrlsWithoutTrailingSlash() {
        assertEquals("http://127.0.0.1:8765", normalizeServerUrl(" http://127.0.0.1:8765/ "))
        assertEquals("https://example.trycloudflare.com", normalizeServerUrl("https://example.trycloudflare.com"))
        assertEquals("http://10.0.2.2:8765", normalizeServerUrl("http://10.0.2.2:8765"))
    }

    @Test
    fun blankInputMeansDefault() {
        assertEquals("", normalizeServerUrl("   "))
    }

    @Test
    fun rejectsUnsupportedUrls() {
        assertNull(normalizeServerUrl("127.0.0.1:8765"))
        assertNull(normalizeServerUrl("ftp://example.com"))
        assertNull(normalizeServerUrl("http://"))
        assertNull(normalizeServerUrl("https://example.com/?a=1"))
        assertNull(normalizeServerUrl("https://exa mple.com"))
    }
}
