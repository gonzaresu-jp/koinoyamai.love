package com.yuzuki.mai_notification

import android.app.Application

/**
 * プロセス起動直後にトップページ HTML のキャッシュ読み込み／並列プリフェッチを開始する。
 *
 * MainActivity.onCreate() での WebView 初期化（Chromium エンジン起動）と
 * ネットワーク取得／ディスク読み込みを並列化することで、初回表示までの待ち時間を短縮する。
 */
class MaiApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        HomeHtmlCache.warmStart(this)
    }
}
