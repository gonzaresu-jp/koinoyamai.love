package com.yuzuki.mai_notification

import android.content.Context
import android.util.Log
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * トップページ（https://koinoyamai.love/）の起動用 HTML キャッシュ兼並列プリフェッチ。
 *
 * - 2 回目以降の起動: プロセス起動直後にディスクから保存済み HTML とセキュリティヘッダを
 *   メモリへ先読みし、WebView の初回トップ要求に対してネットワーク待ち 0ms で即返却する
 *   （Stale-While-Revalidate）。画面内の通知履歴・予定・ログイン状態は Web 側 JS が
 *   API / SSE で自動最新化し、HTML 自体も初回表示完了後にバックグラウンドで更新する。
 * - 初回起動（キャッシュ無し/期限切れ）: Application.onCreate() から即座に別スレッドで
 *   HTML を先行取得し、WebView 初期化の裏で通信待ちを隠蔽する。
 * - 手動リロード（pull-to-refresh）や別ページ遷移には介入しない（起動時の最初の 1 回のみ）。
 */
object HomeHtmlCache {
    private const val TAG = "HomeHtmlCache"
    private const val HOME_URL = "https://koinoyamai.love/"
    private const val EXPECTED_HOST = "koinoyamai.love"
    private const val CACHE_FILE = "home_html_cache.html"
    private const val META_FILE = "home_html_cache.meta"
    private const val META_VERSION = "v2"

    internal const val MIN_HTML_BYTES = 2 * 1024
    internal const val MAX_HTML_BYTES = 512 * 1024
    private const val CACHE_TTL_MS = 7L * 24 * 60 * 60 * 1000 // 7 日
    private const val REFRESH_MIN_INTERVAL_MS = 60_000L // 60 秒以内の連続裏更新を抑制
    private const val PREFETCH_WAIT_MS = 2500L

    /** キャッシュ応答時にも必ず復元するセキュリティヘッダ */
    internal val SECURITY_HEADER_NAMES = listOf(
        "Content-Security-Policy",
        "X-Content-Type-Options",
        "X-Frame-Options",
        "Referrer-Policy",
        "Permissions-Policy"
    )

    internal data class CachedEntry(
        val bytes: ByteArray,
        val securityHeaders: Map<String, String>,
        val fromDisk: Boolean
    )

    internal data class CacheMeta(
        val savedAtMs: Long,
        val lastModified: String?,
        val securityHeaders: Map<String, String>
    )

    private val warmStarted = AtomicBoolean(false)
    private val fetchInFlight = AtomicBoolean(false)
    private val stateLock = Any()
    private val diskLock = Any()

    // stateLock で保護される起動用 1-shot 状態
    private var startupConsumed: Boolean = false
    private var preparedEntry: CachedEntry? = null
    private var readyLatch: CountDownLatch? = null

    @Volatile
    private var lastRefreshAtMs: Long = 0L

    /**
     * Application.onCreate() から呼ぶ。
     * ディスクキャッシュが有効なら即メモリへ読み込み、無ければ並列プリフェッチを開始する。
     */
    fun warmStart(context: Context) {
        if (!warmStarted.compareAndSet(false, true)) return
        val appCtx = context.applicationContext
        val latch = CountDownLatch(1)
        synchronized(stateLock) {
            readyLatch = latch
        }

        Thread({
            try {
                val disk = readValidDiskCache(appCtx)
                if (disk != null) {
                    synchronized(stateLock) {
                        if (!startupConsumed) {
                            preparedEntry = disk
                        }
                    }
                    Log.d(TAG, "warmStart: disk cache ready (${disk.bytes.size} bytes)")
                    return@Thread
                }

                // キャッシュ無し・期限切れ: WebView 初期化と並列に HTML を先行取得
                val fetched = fetchAndSaveSerialized(appCtx, existingLastModified = null)
                if (fetched != null) {
                    synchronized(stateLock) {
                        if (!startupConsumed) {
                            preparedEntry = fetched
                        }
                    }
                    Log.d(TAG, "warmStart: prefetch ready (${fetched.bytes.size} bytes)")
                }
            } catch (e: Exception) {
                Log.w(TAG, "warmStart failed: ${e.message}")
            } finally {
                latch.countDown()
            }
        }, "HomeHtmlWarmStart").apply {
            priority = Thread.MAX_PRIORITY
            start()
        }
    }

    /**
     * WebViewClient.shouldInterceptRequest() から呼ぶ。
     * 起動時の最初のトップページ GET のみキャッシュまたはプリフェッチ結果を返す。
     * 対象外・失敗時は null を返して WebView の通常通信にフォールバックする。
     */
    fun interceptStartupHome(request: WebResourceRequest?): WebResourceResponse? {
        if (request == null) return null
        if (!request.isForMainFrame) return null
        if (!request.method.equals("GET", ignoreCase = true)) return null
        val uri = request.url ?: return null
        if (!isHomeTargetUrl(uri.scheme, uri.host, uri.path, uri.query)) return null

        val latch: CountDownLatch?
        val immediate: CachedEntry?
        synchronized(stateLock) {
            // 起動時の最初の 1 回だけ適用（pull-to-refresh 等では常にネットワークから取得する）
            if (startupConsumed) return null
            immediate = preparedEntry
            if (immediate != null) {
                startupConsumed = true
                preparedEntry = null
                latch = null
            } else {
                latch = readyLatch
            }
        }

        val entry = immediate ?: run {
            if (latch != null && latch.count > 0) {
                try {
                    latch.await(PREFETCH_WAIT_MS, TimeUnit.MILLISECONDS)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    synchronized(stateLock) {
                        startupConsumed = true
                        preparedEntry = null
                    }
                    return null
                }
            }
            synchronized(stateLock) {
                if (startupConsumed) return null
                startupConsumed = true
                val e = preparedEntry
                preparedEntry = null
                e
            }
        } ?: return null

        // CSP が欠落しているエントリは安全のため使用せず通常ロードにフォールバック
        if (!hasRequiredSecurityHeaders(entry.securityHeaders)) {
            Log.w(TAG, "interceptStartupHome: missing required security headers, fallback to network")
            return null
        }

        val source = if (entry.fromDisk) "disk-cache" else "prefetch"
        Log.d(TAG, "interceptStartupHome: served from $source (${entry.bytes.size} bytes)")

        val headers = LinkedHashMap<String, String>(entry.securityHeaders.size + 2)
        headers.putAll(entry.securityHeaders)
        headers["Cache-Control"] = "no-cache, must-revalidate"
        headers["X-Mai-Html-Source"] = source

        return WebResourceResponse(
            "text/html",
            "UTF-8",
            200,
            "OK",
            headers,
            ByteArrayInputStream(entry.bytes)
        )
    }

    /** トップページ以外を開く／状態復元で起動キャッシュを使わない場合にメモリバッファを解放する */
    fun discardStartupBuffer() {
        synchronized(stateLock) {
            startupConsumed = true
            preparedEntry = null
        }
    }

    /**
     * 初回表示完了後にバックグラウンドで最新 HTML を取得し、次回起動用のキャッシュを更新する。
     * 既に最新（HTTP 304）ならディスク書き込みは行わない。
     */
    fun refreshInBackground(context: Context) {
        val now = System.currentTimeMillis()
        if (now - lastRefreshAtMs < REFRESH_MIN_INTERVAL_MS) return

        val appCtx = context.applicationContext
        Thread({
            try {
                val meta = synchronized(diskLock) { readMetaLocked(appCtx) }
                // セキュリティヘッダ欠落の旧メタしか無い場合は If-Modified-Since を送らず 200 で再取得
                val lm = if (hasRequiredSecurityHeaders(meta.securityHeaders)) meta.lastModified else null
                fetchAndSaveSerialized(appCtx, existingLastModified = lm)
            } catch (e: Exception) {
                Log.w(TAG, "background refresh failed: ${e.message}")
            }
        }, "HomeHtmlRefresh").start()
    }

    /**
     * warmStart（初回プリフェッチ）と refreshInBackground の並行通信・同時書込みを防ぐ。
     */
    private fun fetchAndSaveSerialized(context: Context, existingLastModified: String?): CachedEntry? {
        if (!fetchInFlight.compareAndSet(false, true)) return null
        return try {
            fetchAndSave(context, existingLastModified)
        } finally {
            fetchInFlight.set(false)
        }
    }

    private fun readMetaLocked(context: Context): CacheMeta {
        val file = File(context.cacheDir, META_FILE)
        if (!file.exists()) return CacheMeta(0L, null, emptyMap())
        return try {
            parseMeta(file.readText(Charsets.UTF_8))
        } catch (_: Exception) {
            CacheMeta(0L, null, emptyMap())
        }
    }

    private fun writeMetaLocked(
        context: Context,
        savedAtMs: Long,
        lastModified: String?,
        securityHeaders: Map<String, String>
    ) {
        val target = File(context.cacheDir, META_FILE)
        val tmp = File(context.cacheDir, "$META_FILE.tmp")
        try {
            val content = serializeMeta(CacheMeta(savedAtMs, lastModified, securityHeaders))
            tmp.writeText(content, Charsets.UTF_8)
            if (!tmp.renameTo(target)) {
                target.writeText(content, Charsets.UTF_8)
                tmp.delete()
            }
        } catch (e: Exception) {
            tmp.delete()
            Log.w(TAG, "writeMeta failed: ${e.message}")
        }
    }

    private fun readValidDiskCache(context: Context): CachedEntry? = synchronized(diskLock) {
        val file = File(context.cacheDir, CACHE_FILE)
        if (!file.exists()) return null
        val len = file.length()
        if (len < MIN_HTML_BYTES || len > MAX_HTML_BYTES) return null

        val meta = readMetaLocked(context)
        val now = System.currentTimeMillis()
        if (meta.savedAtMs <= 0L || now - meta.savedAtMs > CACHE_TTL_MS) return null
        if (!hasRequiredSecurityHeaders(meta.securityHeaders)) return null

        return try {
            val bytes = file.readBytes()
            if (isValidHomeHtml(bytes)) {
                CachedEntry(bytes, meta.securityHeaders, fromDisk = true)
            } else {
                null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun saveDiskCacheLocked(
        context: Context,
        bytes: ByteArray,
        lastModified: String?,
        securityHeaders: Map<String, String>
    ) {
        val target = File(context.cacheDir, CACHE_FILE)
        val tmp = File(context.cacheDir, "$CACHE_FILE.tmp")
        try {
            tmp.writeBytes(bytes)
            if (!tmp.renameTo(target)) {
                target.writeBytes(bytes)
                tmp.delete()
            }
            writeMetaLocked(context, System.currentTimeMillis(), lastModified, securityHeaders)
        } catch (e: Exception) {
            tmp.delete()
            Log.w(TAG, "saveDiskCache failed: ${e.message}")
        }
    }

    private fun fetchAndSave(context: Context, existingLastModified: String?): CachedEntry? {
        val conn = (URL(HOME_URL).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 6_000
            readTimeout = 6_000
            // キャプティブポータル等の別ホストリダイレクトによる同一オリジンキャッシュ汚染を防ぐため追従しない
            instanceFollowRedirects = false
            // Accept-Encoding は手動設定しない（HttpURLConnection の自動 gzip 要求・自動解凍を活かす）
            setRequestProperty("Accept", "text/html,application/xhtml+xml")
            if (!existingLastModified.isNullOrBlank()) {
                setRequestProperty("If-Modified-Since", sanitizeHeaderValue(existingLastModified))
            }
        }
        return try {
            val code = conn.responseCode
            val finalUrl = conn.url
            if (!isHomeTargetUrl(finalUrl.protocol, finalUrl.host, finalUrl.path, finalUrl.query)) {
                Log.w(TAG, "unexpected final URL skipped: $finalUrl")
                return null
            }

            if (code == HttpURLConnection.HTTP_NOT_MODIFIED) {
                synchronized(diskLock) {
                    val prev = readMetaLocked(context)
                    if (hasRequiredSecurityHeaders(prev.securityHeaders)) {
                        writeMetaLocked(context, System.currentTimeMillis(), existingLastModified, prev.securityHeaders)
                    }
                }
                lastRefreshAtMs = System.currentTimeMillis()
                Log.d(TAG, "background refresh: 304 Not Modified")
                return null
            }
            if (code != HttpURLConnection.HTTP_OK) {
                Log.w(TAG, "fetch HTTP $code")
                return null
            }
            val ct = conn.contentType?.lowercase().orEmpty()
            if (!ct.contains("text/html")) {
                Log.w(TAG, "unexpected content-type: $ct")
                return null
            }

            val securityHeaders = extractSecurityHeaders(conn)
            if (!hasRequiredSecurityHeaders(securityHeaders)) {
                Log.w(TAG, "missing required security headers from server; skip caching")
                return null
            }

            val bytes = conn.inputStream.use { readBounded(it, MAX_HTML_BYTES) } ?: return null
            if (!isValidHomeHtml(bytes)) {
                Log.w(TAG, "invalid HTML body skipped (${bytes.size} bytes)")
                return null
            }

            val lm = conn.getHeaderField("Last-Modified")?.let { sanitizeHeaderValue(it) }?.ifEmpty { null }
            synchronized(diskLock) {
                saveDiskCacheLocked(context, bytes, lm, securityHeaders)
            }
            lastRefreshAtMs = System.currentTimeMillis()
            Log.d(TAG, "cache updated (${bytes.size} bytes)")
            CachedEntry(bytes, securityHeaders, fromDisk = false)
        } finally {
            conn.disconnect()
        }
    }

    private fun extractSecurityHeaders(conn: HttpURLConnection): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        for (name in SECURITY_HEADER_NAMES) {
            val raw = conn.getHeaderField(name) ?: continue
            val sanitized = sanitizeHeaderValue(raw)
            if (sanitized.isNotEmpty()) {
                out[name] = sanitized
            }
        }
        return out
    }

    private fun readBounded(input: InputStream, maxBytes: Int): ByteArray? {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            total += n
            if (total > maxBytes) return null
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    // --------------------------------------------------------- 純粋関数（単体テスト対象）

    internal fun isHomeTargetUrl(scheme: String?, host: String?, path: String?, query: String?): Boolean {
        if (scheme?.lowercase() != "https") return false
        if (host?.lowercase() != EXPECTED_HOST) return false
        if (!path.isNullOrEmpty() && path != "/") return false
        if (query != null) return false
        return true
    }

    internal fun sanitizeHeaderValue(raw: String): String =
        raw.replace("\r", "").replace("\n", "").trim()

    internal fun hasRequiredSecurityHeaders(headers: Map<String, String>): Boolean {
        val csp = headers["Content-Security-Policy"]?.trim().orEmpty()
        return csp.isNotEmpty()
    }

    internal fun serializeMeta(meta: CacheMeta): String = buildString {
        append(META_VERSION).append('\n')
        append("savedAt=").append(meta.savedAtMs).append('\n')
        meta.lastModified?.let { lm ->
            val clean = sanitizeHeaderValue(lm)
            if (clean.isNotEmpty()) append("lastModified=").append(clean).append('\n')
        }
        for ((k, v) in meta.securityHeaders) {
            if (k !in SECURITY_HEADER_NAMES) continue
            val cleanV = sanitizeHeaderValue(v)
            if (cleanV.isNotEmpty()) {
                append("header:").append(k).append('=').append(cleanV).append('\n')
            }
        }
    }

    internal fun parseMeta(raw: String): CacheMeta {
        val lines = raw.lineSequence().map { it.trimEnd('\r') }.toList()
        if (lines.firstOrNull() != META_VERSION) {
            // 旧形式（v1・セキュリティヘッダ無し）は無効扱いにして再取得させる
            return CacheMeta(0L, null, emptyMap())
        }
        var savedAt = 0L
        var lastModified: String? = null
        val headers = LinkedHashMap<String, String>()
        for (i in 1 until lines.size) {
            val line = lines[i]
            if (line.isEmpty()) continue
            when {
                line.startsWith("savedAt=") -> {
                    savedAt = line.removePrefix("savedAt=").trim().toLongOrNull() ?: 0L
                }
                line.startsWith("lastModified=") -> {
                    lastModified = sanitizeHeaderValue(line.removePrefix("lastModified=")).ifEmpty { null }
                }
                line.startsWith("header:") -> {
                    val rest = line.removePrefix("header:")
                    val eq = rest.indexOf('=')
                    if (eq > 0) {
                        val name = rest.substring(0, eq)
                        val value = sanitizeHeaderValue(rest.substring(eq + 1))
                        if (name in SECURITY_HEADER_NAMES && value.isNotEmpty()) {
                            headers[name] = value
                        }
                    }
                }
            }
        }
        return CacheMeta(savedAt, lastModified, headers)
    }

    /**
     * 途中切断・エラーページ・キャプティブポータル等を誤ってキャッシュしないための検証。
     * サイズ範囲・HTML 構造に加え、自サイト固有の canonical タグを含むことを確認する。
     */
    internal fun isValidHomeHtml(bytes: ByteArray): Boolean {
        if (bytes.size < MIN_HTML_BYTES || bytes.size > MAX_HTML_BYTES) return false
        val headLen = minOf(bytes.size, 4096)
        val head = String(bytes, 0, headLen, Charsets.UTF_8).lowercase()
        val tailStart = (bytes.size - 512).coerceAtLeast(0)
        val tail = String(bytes, tailStart, bytes.size - tailStart, Charsets.UTF_8).lowercase()
        val hasOpen = head.contains("<!doctype html") || head.contains("<html")
        val hasClose = tail.contains("</html>")
        val hasOwnCanonical = head.contains("""rel="canonical" href="https://koinoyamai.love/"""") ||
            head.contains("""href="https://koinoyamai.love/" rel="canonical"""")
        return hasOpen && hasClose && hasOwnCanonical
    }
}
