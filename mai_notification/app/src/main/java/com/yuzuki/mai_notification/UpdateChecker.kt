package com.yuzuki.mai_notification

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.appcompat.app.AlertDialog
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * アプリの更新確認とアプリ内ダウンロード（Windows 版の desktop.json と同じ方式）。
 *
 * サーバーの dl/android.json:
 *   { "versionCode": 6, "versionName": "1.5", "url": "https://.../mai-notification.apk", "sha256": "...", "notes": "..." }
 *
 * - 起動時に確認（6時間に1回まで）。新しい versionCode があればダイアログで案内する
 * - 「インストール」でアプリ内に APK をダウンロードし、そのまま標準インストーラを起動する
 *   （Android のセキュリティ仕様により、最後の確認画面はユーザー操作が必須）
 * - Android 8.0+ は初回だけ「このアプリからの不明なアプリのインストール許可」が必要。
 *   未許可なら設定画面へ誘導し、確認間隔をリセットして復帰後に再案内する
 * - 通信エラーでダウンロードできなかった時だけブラウザで開く従来方式へフォールバック
 *   （リダイレクト・SHA-256・パッケージ名・署名の検証に失敗した時はブラウザへ誘導せず中断する）
 * - 通信・解析に失敗しても何もしない（アプリの動作には影響させない）
 */
object UpdateChecker {
    private const val TAG = "MaiUpdate"
    private const val FEED_URL = "https://koinoyamai.love/dl/android.json"
    private const val PREFS = "mai_update"
    private const val KEY_LAST_CHECK = "last_check_ms"
    private const val MIN_INTERVAL_MS = 6 * 60 * 60 * 1000L
    private const val FILE_PROVIDER_SUFFIX = ".fileprovider"
    private const val APK_NAME = "mai-notification.apk"
    private const val MIN_APK_BYTES = 100_000L
    private const val APK_PACKAGE = "com.yuzuki.mai_notification"

    @Volatile
    private var downloading = false

    fun currentVersionCode(context: Context): Long = BuildConfig.VERSION_CODE.toLong()

    fun currentVersionName(context: Context): String = BuildConfig.VERSION_NAME

    fun checkOnLaunch(activity: Activity) {
        val prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        if (now - prefs.getLong(KEY_LAST_CHECK, 0L) < MIN_INTERVAL_MS) return
        prefs.edit().putLong(KEY_LAST_CHECK, now).apply()

        Thread {
            try {
                val conn = (URL("$FEED_URL?t=$now").openConnection() as HttpURLConnection).apply {
                    connectTimeout = 10_000
                    readTimeout = 10_000
                    setRequestProperty("Cache-Control", "no-cache")
                }
                val body = try {
                    if (conn.responseCode != 200) return@Thread
                    conn.inputStream.bufferedReader().use { it.readText() }
                } finally {
                    conn.disconnect()
                }
                val feed = JSONObject(body)
                val latestCode = feed.optLong("versionCode", 0L)
                val latestName = feed.optString("versionName", "")
                val url = feed.optString("url", "")
                val sha256 = feed.optString("sha256", "").lowercase()
                val notes = feed.optString("notes", "")
                val current = currentVersionCode(activity)
                Log.d(TAG, "current=$current latest=$latestCode")
                if (latestCode <= current || !isAllowedDistributionUrl(url) || !sha256.matches(Regex("[0-9a-f]{64}"))) return@Thread

                activity.runOnUiThread {
                    if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
                    if (downloading) return@runOnUiThread
                    val msg = buildString {
                        append("新しいバージョン v$latestName が利用できます（現在 v${currentVersionName(activity)}）。")
                        if (notes.isNotBlank()) append("\n\n").append(notes)
                    }
                    var dialog: AlertDialog? = null
                    dialog = AlertDialog.Builder(activity)
                        .setTitle("アップデートがあります")
                        .setMessage(msg)
                        .setPositiveButton("インストール") { _, _ ->
                            onInstallClicked(activity, url, sha256, dialog)
                        }
                        .setNegativeButton("後で", null)
                        .show()
                }
            } catch (e: Exception) {
                Log.w(TAG, "update check failed", e)
            }
        }.start()
    }

    // ---------------------------------------------------------------- install

    private fun onInstallClicked(activity: Activity, url: String, expectedSha256: String, dialog: AlertDialog?) {
        if (activity.isFinishing || activity.isDestroyed || downloading) return

        // Android 8.0+ : このアプリ単位での「不明なアプリのインストール許可」
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()
        ) {
            // 設定から戻った直後にすぐ再案内できるよう確認間隔をリセット
            activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit().remove(KEY_LAST_CHECK).apply()
            try { dialog?.dismiss() } catch (_: Exception) {}
            try {
                activity.startActivity(Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${activity.packageName}")
                ))
                AlertDialog.Builder(activity)
                    .setTitle("許可が必要です")
                    .setMessage("「このアプリ」のスイッチをオンにしてから、アプリに戻ってください。戻るともう一度アップデート案内が出ます。")
                    .setPositiveButton("OK", null)
                    .show()
            } catch (e: Exception) {
                Log.w(TAG, "open install permission settings failed", e)
            }
            return
        }

        try { dialog?.dismiss() } catch (_: Exception) {}
        startDownload(activity, url, expectedSha256)
    }

    /**
     * ダウンロード結果。
     * - [Ok]: 整合性・パッケージ名・署名をすべて検証済みの APK
     * - [NetworkError]: 通信の失敗（接続不可・タイムアウト・サーバーエラー等）。ブラウザでの再取得を案内してよい
     * - [VerificationFailed]: リダイレクト・SHA-256 不一致・パッケージ名不一致・署名不一致など。
     *   改ざんや配布元の取り違えの可能性があるため、ブラウザへは誘導せずに中断する
     */
    private sealed class DownloadResult {
        class Ok(val file: File) : DownloadResult()
        object NetworkError : DownloadResult()
        class VerificationFailed(val reason: String) : DownloadResult()
    }

    private fun startDownload(activity: Activity, url: String, expectedSha256: String) {
        if (downloading) return
        downloading = true

        val progress = AlertDialog.Builder(activity)
            .setTitle("アップデート")
            .setMessage("ダウンロード中…")
            .setCancelable(false)
            .show()

        Thread {
            val result = try {
                downloadApk(activity, url, expectedSha256)
            } catch (e: Exception) {
                Log.w(TAG, "download failed", e)
                DownloadResult.NetworkError
            }
            activity.runOnUiThread {
                downloading = false
                try { progress.dismiss() } catch (_: Exception) {}
                if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
                when (result) {
                    is DownloadResult.Ok -> installApk(activity, result.file, url)
                    is DownloadResult.NetworkError ->
                        fallbackToBrowser(activity, url, "通信エラーが発生しました。")
                    is DownloadResult.VerificationFailed -> {
                        Log.w(TAG, "update verification failed: ${result.reason}")
                        showVerificationError(activity)
                    }
                }
            }
        }.start()
    }

    /** アプリ専用領域へダウンロード（ストレージ権限は不要） */
    private fun downloadApk(context: Context, url: String, expectedSha256: String): DownloadResult {
        if (!isAllowedDistributionUrl(url)) return DownloadResult.VerificationFailed("url")
        val dir = File(context.filesDir, "updates")
        if (!dir.exists() && !dir.mkdirs()) return DownloadResult.NetworkError
        val dest = File(dir, APK_NAME)
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000
            readTimeout = 60_000
            instanceFollowRedirects = false
            setRequestProperty("Cache-Control", "no-cache")
        }
        var verified = false
        try {
            val code = try {
                conn.responseCode
            } catch (e: java.io.IOException) {
                Log.w(TAG, "download connect failed", e)
                return DownloadResult.NetworkError
            }
            // リダイレクトは追従しない（配布元の固定）。3xx は検証失敗として扱う
            if (code in 300..399) return DownloadResult.VerificationFailed("redirect")
            if (code != 200) return DownloadResult.NetworkError
            try {
                conn.inputStream.use { ins ->
                    FileOutputStream(dest).use { out ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = ins.read(buf)
                            if (n < 0) break
                            out.write(buf, 0, n)
                        }
                        out.fd.sync()
                    }
                }
            } catch (e: java.io.IOException) {
                Log.w(TAG, "download read failed", e)
                return DownloadResult.NetworkError
            }
            if (dest.length() < MIN_APK_BYTES) return DownloadResult.VerificationFailed("size")
            if (sha256(dest) != expectedSha256.lowercase()) return DownloadResult.VerificationFailed("sha256")
            val info = readArchiveInfo(context, dest) ?: return DownloadResult.VerificationFailed("archive")
            if (info.packageName != APK_PACKAGE) return DownloadResult.VerificationFailed("package")
            if (!hasSameSigningCertificate(context, dest, info)) return DownloadResult.VerificationFailed("signature")
            verified = true
            return DownloadResult.Ok(dest)
        } finally {
            conn.disconnect()
            // 検証済みでないファイル（部分ダウンロード含む）は必ず消す
            if (!verified) runCatching { dest.delete() }
        }
    }

    private fun readArchiveInfo(context: Context, apk: File): PackageInfo? {
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
            PackageManager.GET_SIGNING_CERTIFICATES
        else @Suppress("DEPRECATION") PackageManager.GET_SIGNATURES
        return context.packageManager.getPackageArchiveInfo(apk.absolutePath, flags)
    }

    private fun showVerificationError(activity: Activity) {
        if (activity.isFinishing || activity.isDestroyed) return
        AlertDialog.Builder(activity)
            .setTitle("アップデート")
            .setMessage("ダウンロードしたファイルを確認できなかったため、アップデートを中止しました。時間をおいて再度お試しください。")
            .setPositiveButton("OK", null)
            .show()
    }

    private fun installApk(activity: Activity, file: File, url: String) {
        try {
            val uri = FileProvider.getUriForFile(
                activity, activity.packageName + FILE_PROVIDER_SUFFIX, file)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(intent)
        } catch (e: Exception) {
            Log.w(TAG, "installer launch failed", e)
            fallbackToBrowser(activity, url, "インストール画面を開けませんでした。")
        }
    }

    private fun isAllowedDistributionUrl(raw: String): Boolean {
        val uri = runCatching { Uri.parse(raw) }.getOrNull() ?: return false
        return uri.scheme.equals("https", true) &&
            uri.host.equals("koinoyamai.love", true) &&
            (uri.port == -1 || uri.port == 443) &&
            uri.userInfo == null && uri.fragment == null &&
            uri.toString().none { it.code < 0x20 || it == '\\' }
    }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                digest.update(buffer, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun hasSameSigningCertificate(context: Context, apk: File, archive: PackageInfo): Boolean {
        val pm = context.packageManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val current = pm.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
            val expected = current.signingInfo?.apkContentsSigners
                ?.map { it.toCharsString() }?.toSet().orEmpty()
            if (expected.isEmpty()) return false
            val actual = archive.signingInfo?.apkContentsSigners
                ?.map { it.toCharsString() }?.toSet()
            if (actual != null) return actual.isNotEmpty() && actual == expected
            // 一部の端末では未インストール APK に対して signingInfo が null になるため、
            // GET_SIGNATURES で取り直して比較する（取得できなければ失敗扱い）
            @Suppress("DEPRECATION")
            val legacy = pm.getPackageArchiveInfo(apk.absolutePath, PackageManager.GET_SIGNATURES)
            @Suppress("DEPRECATION")
            val legacyActual = legacy?.signatures?.map { it.toCharsString() }?.toSet().orEmpty()
            return legacy?.packageName == APK_PACKAGE && legacyActual.isNotEmpty() && legacyActual == expected
        }
        @Suppress("DEPRECATION")
        val current = pm.getPackageInfo(context.packageName, PackageManager.GET_SIGNATURES)
        @Suppress("DEPRECATION")
        val expected = current.signatures?.map { it.toCharsString() }?.toSet().orEmpty()
        @Suppress("DEPRECATION")
        val actual = archive.signatures?.map { it.toCharsString() }?.toSet().orEmpty()
        return expected.isNotEmpty() && actual == expected
    }

    private fun fallbackToBrowser(activity: Activity, url: String, reason: String?) {
        if (activity.isFinishing || activity.isDestroyed) return
        AlertDialog.Builder(activity)
            .setTitle("アップデート")
            .setMessage((reason?.let { "$it\n\n" } ?: "") +
                "ブラウザでダウンロードします。ダウンロードが終わったら、通知またはファイル一覧から開いてください。")
            .setPositiveButton("ブラウザで開く") { _, _ ->
                try { activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                catch (e: Exception) { Log.w(TAG, "open url failed", e) }
            }
            .setNegativeButton("キャンセル", null)
            .show()
    }
}
