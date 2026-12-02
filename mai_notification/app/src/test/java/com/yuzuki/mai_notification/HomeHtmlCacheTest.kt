package com.yuzuki.mai_notification

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HomeHtmlCacheTest {

    private fun makeValidHtml(extraBody: String = "x".repeat(3000)): ByteArray {
        val html = """
            <!doctype html>
            <html lang="ja">
            <head>
            <link rel="canonical" href="https://koinoyamai.love/" />
            </head>
            <body>$extraBody</body>
            </html>
        """.trimIndent()
        return html.toByteArray(Charsets.UTF_8)
    }

    @Test
    fun isHomeTargetUrl_acceptsOnlyRootHttps() {
        assertTrue(HomeHtmlCache.isHomeTargetUrl("https", "koinoyamai.love", "", null))
        assertTrue(HomeHtmlCache.isHomeTargetUrl("https", "koinoyamai.love", "/", null))
        assertTrue(HomeHtmlCache.isHomeTargetUrl("HTTPS", "KOINOYAMAI.LOVE", "/", null))

        assertFalse(HomeHtmlCache.isHomeTargetUrl("http", "koinoyamai.love", "/", null))
        assertFalse(HomeHtmlCache.isHomeTargetUrl("https", "evil.example", "/", null))
        assertFalse(HomeHtmlCache.isHomeTargetUrl("https", "sub.koinoyamai.love", "/", null))
        assertFalse(HomeHtmlCache.isHomeTargetUrl("https", "koinoyamai.love", "/archive/", null))
        assertFalse(HomeHtmlCache.isHomeTargetUrl("https", "koinoyamai.love", "/", "foo=1"))
    }

    @Test
    fun isValidHomeHtml_acceptsValidOwnPageAndRejectsInvalid() {
        assertTrue(HomeHtmlCache.isValidHomeHtml(makeValidHtml()))

        // サイズ下限未満
        assertFalse(HomeHtmlCache.isValidHomeHtml(makeValidHtml(extraBody = "short")))

        // サイズ上限超過
        assertFalse(HomeHtmlCache.isValidHomeHtml(makeValidHtml(extraBody = "x".repeat(HomeHtmlCache.MAX_HTML_BYTES + 100))))

        // 閉じタグ欠損（途中切断）
        val truncated = """<!doctype html><html><head><link rel="canonical" href="https://koinoyamai.love/" /></head><body>${"x".repeat(3000)}""".toByteArray()
        assertFalse(HomeHtmlCache.isValidHomeHtml(truncated))

        // キャプティブポータル等の第三者 HTML（canonical 不一致）
        val portal = """<!doctype html><html><head><title>Wi-Fi Login</title></head><body>${"x".repeat(3000)}</body></html>""".toByteArray()
        assertFalse(HomeHtmlCache.isValidHomeHtml(portal))
    }

    @Test
    fun metaSerializeAndParse_roundTripAndSanitizeNewlines() {
        val headers = mapOf(
            "Content-Security-Policy" to "default-src 'self';\r\nscript-src 'self'",
            "X-Content-Type-Options" to "nosniff",
            "X-Frame-Options" to "DENY",
            "Referrer-Policy" to "no-referrer",
            "Permissions-Policy" to "geolocation=()",
            "Ignored-Header" to "should-not-persist"
        )
        val serialized = HomeHtmlCache.serializeMeta(
            HomeHtmlCache.CacheMeta(
                savedAtMs = 1796213757000L,
                lastModified = "Tue, 01 Dec 2026 17:15:12 GMT\r\nEvil: 1",
                securityHeaders = headers
            )
        )
        val parsed = HomeHtmlCache.parseMeta(serialized)
        assertEquals(1796213757000L, parsed.savedAtMs)
        assertEquals("Tue, 01 Dec 2026 17:15:12 GMTEvil: 1", parsed.lastModified)
        assertEquals("default-src 'self';script-src 'self'", parsed.securityHeaders["Content-Security-Policy"])
        assertEquals("nosniff", parsed.securityHeaders["X-Content-Type-Options"])
        assertEquals("DENY", parsed.securityHeaders["X-Frame-Options"])
        assertEquals("no-referrer", parsed.securityHeaders["Referrer-Policy"])
        assertEquals("geolocation=()", parsed.securityHeaders["Permissions-Policy"])
        assertNull(parsed.securityHeaders["Ignored-Header"])
        assertTrue(HomeHtmlCache.hasRequiredSecurityHeaders(parsed.securityHeaders))
    }

    @Test
    fun parseMeta_rejectsLegacyV1FormatWithoutSecurityHeaders() {
        val legacy = "1796213757000\nTue, 01 Dec 2026 17:15:12 GMT\n"
        val parsed = HomeHtmlCache.parseMeta(legacy)
        assertEquals(0L, parsed.savedAtMs)
        assertFalse(HomeHtmlCache.hasRequiredSecurityHeaders(parsed.securityHeaders))
    }
}
