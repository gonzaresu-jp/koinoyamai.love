<header>
    <div class="header-inner">
        <div class="header-left">
            <img src="/icon.webp" alt="まいちゃんロゴ" class="logo fade" fetchpriority="high" />
            <a href="/" rel="noopener noreferrer" class="header-brand-link">
                <h2 class="fade">まいちゃん通知</h2>
            </a>
            <a href="https://status.koinoyamai.love/" class="header-status-link fade" id="header-status-indicator" title="システムの稼働状況">
                <span class="status-dot"></span>
            </a>
            <!-- 日本時間（端末が日本TZ以外のときだけ header-jst.js が表示する） -->
            <span class="header-jst" id="header-jst" hidden title="日本時間（JST）">
                <span class="header-jst-label">JST</span>
                <span class="header-jst-time" id="header-jst-time">--:--</span>
            </span>
        </div>

        <!-- 検索・ページ移動（コマンドパレット。palette.js が data-palette-open のクリックで開く） -->
        <button type="button" class="header-search-btn fade" data-palette-open aria-haspopup="dialog"
            aria-keyshortcuts="Control+K Meta+K" aria-label="検索・ページ移動" title="検索・ページ移動（Ctrl+K / ⌘K）">
            <i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i>
        </button>

        <!-- ログインボタン（ヘッダー右側に常時表示） -->
        <div class="header-auth fade" id="header-auth">
            <!-- 未ログイン時 -->
            <button class="auth-login-btn google u-hidden" id="header-login-btn" data-auth-action="login"
                aria-label="Googleでログイン">
                <svg width="16" height="16" viewBox="0 0 18 18" fill="none" xmlns="http://www.w3.org/2000/svg"
                    aria-hidden="true">
                    <path
                        d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844c-.209 1.125-.843 2.078-1.796 2.717v2.258h2.908c1.702-1.567 2.684-3.874 2.684-6.615z"
                        fill="#4285F4" />
                    <path
                        d="M9 18c2.43 0 4.467-.806 5.956-2.184l-2.908-2.258c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18z"
                        fill="#34A853" />
                    <path
                        d="M3.964 10.707A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.707V4.961H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.039l3.007-2.332z"
                        fill="#FBBC05" />
                    <path
                        d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.961L3.964 6.293C4.672 4.166 6.656 3.58 9 3.58z"
                        fill="#EA4335" />
                </svg>
            </button>

            <!-- ログイン済み時 -->
            <button type="button" class="auth-user-chip u-hidden" id="header-user-chip" data-open-menu="settings"
                aria-label="アカウントと通知の設定を開く" title="アカウントと通知の設定">
                <!-- src 属性は未ログイン時に空文字のままだと「不正」（一部ブラウザはページURLの再取得を誘発する）。
                     JS（header-auth.js）がログイン後に設定するため、属性自体を持たない -->
                <img class="auth-avatar" id="header-avatar" alt="" width="28" height="28" />
            </button>

            <!-- 読み込み中 -->
            <div class="auth-loading" id="header-auth-loading">
                <span class="auth-loading-dot"></span>
            </div>
        </div>

        <div class="hamburger-slot">
            <div class="hamburger-icon fade" id="hamburger-toggle" role="button" tabindex="0" aria-label="メニューを開く"
                aria-controls="nav-menu" aria-expanded="false">
                <span></span>
                <span></span>
                <span></span>
            </div>
        </div>
    </div>

    <nav id="nav-menu" aria-label="ハンバーガーメニュー">
        <!-- 「通知・設定」と「ページ一覧」を分ける（切り替えは header-menu.js） -->
        <div class="nav-tabs" role="tablist" aria-label="メニューの表示切り替え">
            <button type="button" class="nav-tab" id="nav-tab-settings" role="tab" aria-selected="true"
                aria-controls="nav-panel-settings" data-nav-panel="settings"><i class="fa-solid fa-bell" aria-hidden="true"></i>通知・設定</button>
            <button type="button" class="nav-tab" id="nav-tab-pages" role="tab" aria-selected="false" tabindex="-1"
                aria-controls="nav-panel-pages" data-nav-panel="pages"><i class="fa-solid fa-compass" aria-hidden="true"></i>ページ一覧</button>
        </div>

        <div class="nav-panel" id="nav-panel-settings" role="tabpanel" aria-labelledby="nav-tab-settings">
        <ul class="nav-list">
            <li class="menu-notification-toggle">
                <!-- 画像切り替えコンテナ -->
                <div class="toggle-image-container">
                    <img src="/off.webp" alt="通知オフ" class="toggle-image off" loading="lazy" decoding="async" />
                    <img src="/on.webp" alt="通知オン" class="toggle-image on" loading="lazy" decoding="async" />
                </div>

                <div class="toggle-controls-wrapper">
                    <span>通知を受信する</span>
                    <div class="toggle-notify">
                        <input id="toggle-notify" type="checkbox" aria-label="通知を受信する" />
                        <span class="slider" aria-hidden="true"></span>
                    </div>
                </div>
            </li>

            <!-- 通知が OFF の間は押せない（uiController.js が切り替え、main.js が結果を表示する） -->
            <li>
                <button id="btn-send-test" type="button" aria-describedby="send-test-status" disabled>テスト通知を送信</button>
                <p id="send-test-status" class="nav-inline-status" role="status">通知を ON にするとテスト送信できます</p>
            </li>

            <!-- ナビメニュー内のログイン情報（ログイン済み時のみ表示） -->
            <li class="nav-setting-item nav-auth-info u-hidden" id="nav-auth-info">
                <div class="nav-user-info">
                    <img class="nav-auth-avatar" id="nav-avatar" alt="ユーザーアバター" width="36" height="36" />
                    <div class="nav-user-text">
                        <span class="nav-user-name" id="nav-display-name"></span>
                        <span class="nav-user-email" id="nav-email"></span>
                    </div>
                </div>
                <!-- 推し日数（ログイン時はサーバー保存値を表示） -->
                <div class="nav-oshi-info u-hidden" id="nav-oshi-info">
                    <i class="fa-solid fa-heart nav-oshi-heart" aria-hidden="true"></i>
                    <span id="nav-oshi-days-text"></span>
                </div>
            </li>

            <!-- ログインCTA（未ログイン時のみ表示） -->
            <li class="nav-setting-item nav-login-cta" id="nav-login-cta">
                <div class="nav-login-prompt">
                    <p class="nav-login-desc">ログインするとどのデバイスからでも<br>通知設定や推し日数を引き継げます</p>
                    <div class="nav-login-btns">
                        <button class="nav-auth-btn google" data-auth-action="login">
                            <svg width="14" height="14" viewBox="0 0 18 18" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                                <path d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844c-.209 1.125-.843 2.078-1.796 2.717v2.258h2.908c1.702-1.567 2.684-3.874 2.684-6.615z" fill="#4285F4" />
                                <path d="M9 18c2.43 0 4.467-.806 5.956-2.184l-2.908-2.258c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18z" fill="#34A853" />
                                <path d="M3.964 10.707A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.707V4.961H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.039l3.007-2.332z" fill="#FBBC05" />
                                <path d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.961L3.964 6.293C4.672 4.166 6.656 3.58 9 3.58z" fill="#EA4335" />
                            </svg>
                            Googleでログイン
                        </button>
                    </div>
                </div>
            </li>
            <!-- ログアウトボタン（ログイン済み時のみ） -->
            <li id="nav-logout-item" class="u-hidden">
                <button data-auth-action="logout" class="nav-logout-btn">
                    <img id="nav-logout-avatar" class="nav-logout-avatar" alt="ユーザーアバター">
                    <i class="fa-solid fa-right-from-bracket nav-logout-icon" aria-hidden="true"></i>ログアウト
                </button>
            </li>

            <li class="nav-setting-item">
                <div id="subscriber-name-settings" class="platform-subscriber-name-section">

                    <div class="platform-name-row">
                        <div class="platform-name-label">ユーザー名</div>
                    </div>

                    <div class="platform-name-controls">
                        <div class="subscriber-input-wrapper">
                            <input id="subscriber-name-input" type="text" class="platform-name-input" aria-label="ユーザー名" aria-describedby="subscriber-name-help"
                                placeholder="ユーザー名を入力">

                            <i id="subscriber-linked-icon" class="fa-solid fa-circle-check subscriber-linked u-hidden"
                                role="img" aria-label="保存済み" title="保存済み"></i>
                        </div>

                        <button id="subscriber-name-submit" class="platform-setting-button">保存</button>
                    </div>

                    <p id="subscriber-name-help" class="nav-help-text">通知の登録を見分けるための名前です（任意）。サイトには公開されません。</p>

                    <label for="start" class="platform-name-row">推し始め</label>
                    <input type="date" id="start" name="trip-start" min="2020-01-01" max="2099-12-31"
                        title="推し始めの日付を選択してください" />

                    <div id="subscriber-name-status" class="platform-name-status" role="status"></div>
                </div>
            </li>




            <li class="nav-setting-item">
                <div id="platform-settings">
                    <p id="platform-settings-status" class="nav-inline-status is-error" role="status"></p>
                    <ul class="platform-settings-list">
                        <li>
                            <button id="toggle-twitcasting" class="platform-setting-button is-on">
                                TwitCasting: ON
                            </button>
                        </li>
                        <li>
                            <button id="toggle-youtube" class="platform-setting-button is-on">
                                YouTube: ON
                            </button>
                        </li>
                        <li class="has-status-badge">
                            <button id="toggle-youtube-community" class="platform-setting-button is-on" aria-describedby="status-badge-youtube-community">
                                YouTube Community: ON
                            </button>
                            <span class="nav-status-badge" id="status-badge-youtube-community">停止中</span>
                        </li>
                        <li class="has-status-badge">
                            <button id="toggle-twitch" class="platform-setting-button is-on" aria-describedby="status-badge-twitch">
                                Twitch: ON
                            </button>
                            <span class="nav-status-badge" id="status-badge-twitch">準備中</span>
                        </li>
                        <li class="has-status-badge">
                            <button id="toggle-bilibili" class="platform-setting-button is-on" aria-describedby="status-badge-bilibili">
                                Bilibili: ON
                            </button>
                            <span class="nav-status-badge" id="status-badge-bilibili">準備中</span>
                        </li>
                        <li>
                            <button id="toggle-fanbox" class="platform-setting-button is-on">
                                Pixiv Fanbox: ON
                            </button>
                        </li>
                        <li>
                            <button id="toggle-twitter-main" class="platform-setting-button is-on">
                                Twitter(@koinoya_mai): ON
                            </button>
                        </li>
                        <li>
                            <button id="toggle-twitter-sub" class="platform-setting-button is-on">
                                Twitter(@koinoyamai17): ON
                            </button>
                        </li>
                        <!--<li>
                                <button id="toggle-gipt" class="platform-setting-button is-on">
                                    Gipt: ON
                                </button>
                            </li>-->
                        <li>
                            <button id="toggle-milestone" class="platform-setting-button is-on">
                                記念日通知: ON
                            </button>
                        </li>
                        <li>
                            <button id="toggle-schedule" class="platform-setting-button is-on">
                                スケジュール: ON
                            </button>
                        </li>
                    </ul>
                    <!-- 配信開始アラーム（Android アプリのみ。ブラウザでは非表示） -->
                    <div id="stream-alarm-settings" hidden>
                        <ul class="platform-settings-list">
                            <li>
                                <button id="toggle-stream-alarm" class="platform-setting-button">
                                    配信アラーム: OFF
                                </button>
                            </li>
                            <li class="stream-alarm-offset-row">
                                <span class="platform-setting-label">鳴らすタイミング:</span>
                                <select id="stream-alarm-offset" class="platform-setting-select"
                                    aria-label="配信アラームを鳴らすタイミング">
                                    <option value="0">開始時刻ちょうど</option>
                                    <option value="5">5分前</option>
                                    <option value="10">10分前</option>
                                    <option value="15" selected>15分前</option>
                                    <option value="30">30分前</option>
                                </select>
                            </li>
                            <li>
                                <span id="stream-alarm-status" class="platform-setting-note"></span>
                            </li>
                            <li>
                                <button id="btn-stream-alarm-permission" class="platform-setting-button" hidden>
                                    アラーム権限を開く
                                </button>
                            </li>
                            <li>
                                <button id="btn-stream-alarm-system" class="platform-setting-button" hidden>
                                    標準アラームに設定
                                </button>
                            </li>
                        </ul>
                    </div>
                </div>
            </li>

            <!-- アプリ情報（Android / Windows アプリ利用時のみ JS が表示。通常ブラウザでは非表示） -->
            <li class="nav-section-label nav-app-only" id="nav-app-info-label" hidden><i class="fa-solid fa-mobile-screen-button" aria-hidden="true"></i>アプリ情報</li>
            <li class="nav-setting-item nav-app-only" id="nav-app-info" hidden>
                <div class="nav-app-info-box">
                    <div class="nav-app-version-row">
                        <span class="nav-app-version-label" id="nav-app-platform-label">アプリ</span>
                        <span class="nav-app-version-value" id="nav-app-version-text">---</span>
                    </div>
                    <button type="button" id="btn-check-app-update" class="nav-app-update-btn">
                        <i class="fa-solid fa-rotate" aria-hidden="true"></i>アップデートを確認
                    </button>
                    <p id="nav-app-update-status" class="nav-app-update-status" role="status" aria-live="polite" hidden></p>
                    <a id="nav-app-update-link" class="nav-app-update-link" href="/download/" hidden>
                        <i class="fa-solid fa-download" aria-hidden="true"></i>ダウンロードページへ
                    </a>
                </div>
            </li>
        </ul>
        </div>

        <div class="nav-panel" id="nav-panel-pages" role="tabpanel" aria-labelledby="nav-tab-pages" hidden>
        <ul class="nav-list">
            <li><a href="/" rel="noopener noreferrer"><i class="fa-solid fa-house" aria-hidden="true"></i>ホーム</a></li>
            <li class="nav-section-label"><i class="fa-solid fa-play" aria-hidden="true"></i>コンテンツ</li>
            <li><a href="/archive/" rel="noopener noreferrer"><i class="fa-solid fa-film" aria-hidden="true"></i>配信アーカイブ検索</a></li>
            <li><a href="/twitter-media/" rel="noopener noreferrer"><i class="fa-solid fa-images" aria-hidden="true"></i>メディアアーカイブ</a></li>
            <li><a href="/recap/" rel="noopener noreferrer"><i class="fa-solid fa-calendar-check" aria-hidden="true"></i>1年のまとめ</a></li>
            <li><a href="/mai-room/" rel="noopener noreferrer"><i class="fa-solid fa-door-open" aria-hidden="true"></i>まいちゃんのお部屋</a></li>

            <li class="nav-section-label"><i class="fa-solid fa-circle-info" aria-hidden="true"></i>情報</li>
            <li><a href="/guide/" rel="noopener noreferrer"><i class="fa-solid fa-book-open" aria-hidden="true"></i>使い方・このサービスについて</a></li>
            <li><a href="/logs/" rel="noopener noreferrer"><i class="fa-solid fa-clipboard-list" aria-hidden="true"></i>Update logs</a></li>
            <li><a href="/future/" rel="noopener noreferrer"><i class="fa-solid fa-rocket" aria-hidden="true"></i>今後の開発予定</a></li>
            <li><a href="/privacy/" rel="noopener noreferrer"><i class="fa-solid fa-shield-halved" aria-hidden="true"></i>プライバシーポリシー</a></li>
            <li><a href="/code-signing-policy/" rel="noopener noreferrer"><i class="fa-solid fa-file-signature" aria-hidden="true"></i>コード署名ポリシー</a></li>

            <li class="nav-section-label"><i class="fa-solid fa-life-ring" aria-hidden="true"></i>サポート</li>
            <li><a href="https://status.koinoyamai.love/" rel="noopener noreferrer"><i class="fa-solid fa-heart-pulse" aria-hidden="true"></i>システム稼働状況</a></li>
            <li><a href="/report/"><i class="fa-solid fa-bug" aria-hidden="true"></i>不具合報告</a></li>
            <li><a href="/download/" rel="noopener noreferrer"><i class="fa-solid fa-download" aria-hidden="true"></i>アプリをダウンロード<br>（Android / Windows）</a></li>
            <li><a href="https://github.com/gonzaresu-jp/koinoyamai.love" target="_blank" rel="noopener noreferrer"><i class="fa-brands fa-github" aria-hidden="true"></i>GitHubページ(使用方法)</a></li>
        </ul>
        </div>
    </nav>

    <div id="menu-overlay" class="menu-overlay">
    </div>
</header>



<script src="/js/header-menu.js?v=<?= @filemtime(__DIR__ . '/js/header-menu.js') ?: time(); ?>" defer></script>
<script src="/js/header-auth.js?v=<?= @filemtime(__DIR__ . '/js/header-auth.js') ?: time(); ?>" defer></script>
<script src="/js/header-jst.js?v=<?= @filemtime(__DIR__ . '/js/header-jst.js') ?: time(); ?>" defer></script>
<script src="/js/header-app-info.js?v=<?= @filemtime(__DIR__ . '/js/header-app-info.js') ?: time(); ?>" defer></script>