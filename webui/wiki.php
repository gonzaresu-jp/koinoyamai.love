<?php
// まいちゃんwiki（仮公開）— 検索エンジンに表示されないよう常に noindex
// ピクシブ百科事典形式の記事（本文は手書き・出典準拠・脚注方式）。レイアウト: 目次＋スクロール
$pageTitle = "恋乃夜まい wiki";
// SNSシェア時にこの画像とリード文が出るように（wk-leadと同一）
$pageDesc = "恋乃夜まい（こいのやまい）は、ぶいカノ（Vkano）の0期生 兼 コンテンツプロデューサーであるバーチャルYouTuber。2021年3月21日に初配信を行い、ASMRを中心に雑談・歌枠・ゲームなど幅広い配信を行う。「恋の魔女として生まれた異世界の元お姫様」という設定を持ち、リスナー（ファン）は「だーりん」と呼ばれる。";
require_once __DIR__ . '/_domain.php'; // ドメイン単一ソース（リクエスト導出）
$pageImage = $domain . "/profile.webp?v=" . @filemtime(__DIR__ . "/profile.webp"); // ?v= でCFのimmutableキャッシュを回避
$pageImageAlt = "恋乃夜まい";
$robotsNoindex = true;
$extraHead = '<link rel="stylesheet" href="/css/wiki.css?v=' . @filemtime(__DIR__ . '/css/wiki.css') . '" />';
include __DIR__ . '/head.php';
?>

<body id="app-body">
    <div id="header-slot">
        <?php include __DIR__ . '/header.php'; ?>
    </div>

    <main class="wk-main">
        <h1 class="wk-title">恋乃夜まい <span>wiki</span></h1>

        <div class="wk-lead">
            <img class="wk-lead-img" src="/profile.webp?v=<?= @filemtime(__DIR__ . '/profile.webp') ?>" alt="恋乃夜まい" width="367" height="367" fetchpriority="high" decoding="async" />
            <p class="wk-lead-text">
                <strong>恋乃夜まい</strong>（こいのやまい）は、<strong><a href="https://vkano.jp/" target="_blank" rel="noopener">ぶいカノ</a></strong>の<strong>0期生 兼 コンテンツプロデューサー</strong>であるバーチャルYouTuber<a class="wk-cite" href="#src-2">[2]</a>。
            2021年3月21日に初配信を行い<a class="wk-cite" href="#src-6">[6]</a>、ASMRを中心に雑談・歌枠・ゲームなど幅広い配信を行う。
            「恋の魔女として生まれた異世界の元お姫様」という設定を持ち、リスナー（ファン）は「だーりん」と呼ばれる<a class="wk-cite" href="#src-2">[2]</a>。
            </p>
        </div>

        <p class="wk-note">
            このページは<strong>仮公開</strong>です。検索エンジンには表示されず、URLを知っている人だけが閲覧できます。
            記事本文は手作成（最終更新: 2026年11月29日）。本文中の<span class="wk-cite">[数字]</span>はページ末尾の出典に対応します。
        </p>

        <div class="wk-layout">
            <nav class="wk-toc" aria-label="目次">
                <div class="wk-toc-title">目次</div>
                <ol class="wk-toc-list">
                    <li><a href="#profile">プロフィール</a></li>
                    <li><a href="#debut">自己紹介動画</a></li>
                    <li><a href="#overview">概要</a></li>
                    <li><a href="#history">経歴</a></li>
                    <li><a href="#person">人物</a></li>
                    <li><a href="#costumes">衣装</a></li>
                    <li><a href="#links">外部リンク</a></li>
                    <li><a href="#sources">出典</a></li>
                </ol>
            </nav>

            <div class="wk-content wk-article">

                <section class="wk-section" id="profile">
                    <h2>プロフィール</h2>
                    <table class="wk-infobox">
                        <tbody>
                            <tr><th>名前</th><td>恋乃夜まい（こいのやまい）<br><small><a href="https://www.youtube.com/@koinoyamaich" target="_blank" rel="noopener">Koinoya Mai</a>（英語表記）／<a href="https://space.bilibili.com/1900434152" target="_blank" rel="noopener">恋乃夜舞</a>（中国語表記・bilibili名義）</small></td></tr>
                            <tr><th>誕生日</th><td>1月7日<a class="wk-cite" href="#src-2">[2]</a></td></tr>
                            <tr><th>身長</th><td>162cm<a class="wk-cite" href="#src-2">[2]</a></td></tr>
                            <tr><th>年齢</th><td>約24万歳<a class="wk-cite" href="#src-1">[1]</a><span class="wk-ref">※</span></td></tr>
                            <tr><th>初配信</th><td>2021年3月21日<a class="wk-cite" href="#src-6">[6]</a></td></tr>
                            <tr><th>所属</th><td><a href="https://vkano.jp/" target="_blank" rel="noopener">ぶいカノ</a>0期生 兼 コンテンツプロデューサー<a class="wk-cite" href="#src-2">[2]</a><a class="wk-cite" href="#src-1">[1]</a><br><small>2025年7月17日設立の事務所。旧・プロプロプロダクション2期生 → めるれっとを経て現所属</small></td></tr>
                            <tr><th>ファンネーム</th><td>だーりん（まいのだーりん）<a class="wk-cite" href="#src-14">[14]</a><br><small>2026年2月4日に旧「恋びと同盟」から正式変更<a class="wk-cite" href="#src-14">[14]</a></small></td></tr>
                            <tr><th>ファンクラブ</th><td><a href="https://koinoya-mai.fanbox.cc/" target="_blank" rel="noopener">Pixiv Fanbox</a><a class="wk-cite" href="#src-2">[2]</a><br><small>旧・Fanicon「舞踏会」（2022年開設）から移行<a class="wk-cite" href="#src-7">[7]</a></small></td></tr>
                            <tr><th>推しマーク</th><td>💗🥄<a class="wk-cite" href="#src-12">[12]</a></td></tr>
                            <tr><th>イメージカラー</th><td><span class="wk-swatch"></span><b>#B11E7C</b>（#b11e7c ／ RGB(177, 30, 124) ／ 「ラズベリー」）<a class="wk-cite" href="#src-26">[26]</a></td></tr>
                            <tr><th>リスナーの呼称</th><td>だーりん<a class="wk-cite" href="#src-2">[2]</a></td></tr>
                            <tr><th>一人称</th><td>まい<a class="wk-cite" href="#src-31">[31]</a></td></tr>
                            <tr><th>MBTI</th><td>INFP-A<a class="wk-cite" href="#src-27">[27]</a></td></tr>
                            <tr><th>血液型</th><td>O型<a class="wk-cite" href="#src-29">[29]</a></td></tr>
                            <tr><th>キャラクターデザイン</th><td>MAIRO<a class="wk-cite" href="#src-1">[1]</a></td></tr>
                            <tr><th>モーションデザイン</th><td>はちゃち<a class="wk-cite" href="#src-1">[1]</a></td></tr>
                            <tr><th>配信タグ</th><td>#dear_mai（ラブレター）<br>#koinoyart（ファンアート）<br>#濃いのやまい（R18）<a class="wk-cite" href="#src-12">[12]</a></td></tr>
                            <tr><th>登録者数</th><td>YTメインチャンネル約29.8万人（2026年10月時点）<a class="wk-cite" href="#src-30">[30]</a></td></tr>
                            <tr><th>主な活動</th><td>ASMR・雑談・歌枠・ゲーム<a class="wk-cite" href="#src-32">[32]</a></td></tr>
                        </tbody>
                    </table>
                    <p class="wk-src-note"><span class="wk-ref">※</span> 魔界年齢。本人の配信でも「24万歳の恋の魔女」と語っている<a class="wk-cite" href="#src-31">[31]</a>。</p>
                </section>

                <section class="wk-section" id="debut">
                    <h2>自己紹介動画</h2>
                    <div class="wk-video-list">
                        <div class="wk-video-card">
                            <a class="wk-video-thumb" href="https://www.youtube.com/watch?v=IJ4rZr5XCto" target="_blank" rel="noopener" aria-label="自己紹介動画をYouTubeで開く">
                                <img src="https://i.ytimg.com/vi/IJ4rZr5XCto/mqdefault.jpg" alt="" width="160" height="90" loading="lazy" decoding="async" />
                            </a>
                            <div class="wk-video-body">
                                <a class="wk-video-title" href="https://www.youtube.com/watch?v=IJ4rZr5XCto" target="_blank" rel="noopener"><b>【自己紹介】はじめまして！恋乃夜まいです♡【新人Vtuber】</b></a>
                                <span>2021年3月19日公開・デビュー前の自己紹介動画<a class="wk-cite" href="#src-6">[6]</a></span>
                            </div>
                        </div>
                        <div class="wk-video-card">
                            <a class="wk-video-thumb" href="https://www.youtube.com/watch?v=9_NKkfrQODc" target="_blank" rel="noopener" aria-label="初配信アーカイブをYouTubeで開く">
                                <img src="https://i.ytimg.com/vi/9_NKkfrQODc/mqdefault.jpg" alt="" width="160" height="90" loading="lazy" decoding="async" />
                            </a>
                            <div class="wk-video-body">
                                <a class="wk-video-title" href="https://www.youtube.com/watch?v=9_NKkfrQODc" target="_blank" rel="noopener"><b>【初配信】はじめまして！恋乃夜まいです♡【新人Vtuber】</b></a>
                                <span>2021年3月21日・初配信アーカイブ<a class="wk-cite" href="#src-6">[6]</a></span>
                            </div>
                        </div>
                    </div>
                </section>

                <section class="wk-section" id="overview">
                    <h2>概要</h2>

                    <p>恋乃夜まいは、「恋の魔女として生まれた異世界の元お姫様」という設定のバーチャルYouTuberである。魔力の暴走から逃れて魔法の存在しない地球へやってきたが、その身体は「ドキドキ」を食べないと生きていけないという設定で、決め台詞は「君のドキドキ…食べさせてくれない？」<a class="wk-cite" href="#src-2">[2]</a>。異世界の元お姫様という出自に似合わず、だーりんの前ではやわらかく甘えている。</p>

                    <p>容姿は黒のロングヘアーにパープルのツートンメッシュ、左目近くに泣きぼくろ、右耳に大きめのピアスが特徴<a class="wk-cite" href="#src-1">[1]</a>。メタ的な存在でもあり、自らを「人の手で創られた存在」と認識しており、キャラクターデザインを手がけたMAIRO氏を「ママ」、モーションデザイン担当のはちゃち氏を「パパ」と呼ぶ<a class="wk-cite" href="#src-1">[1]</a>。ファンアートは「#koinoyart」タグで投稿されており<a class="wk-cite" href="#src-12">[12]</a>、pixivでのイラスト文化も盛んだ（<a href="https://www.pixiv.net/tags/%E6%81%8B%E4%B9%83%E5%A4%9C%E3%81%BE%E3%81%84" target="_blank" rel="noopener">イラスト一覧</a>）。</p>

                    <p>配信の中心はASMRである。初配信から1週間ほどでASMR枠を開始し、初期は3Dio、2021年9月にはKU100を導入して高音質な囁き配信を続けている<a class="wk-cite" href="#src-1">[1]</a><a class="wk-cite" href="#src-6">[6]</a>。アーカイブの収録本数ではASMRが全カテゴリ中最多で、全体の約4割を占める<a class="wk-cite" href="#src-32">[32]</a>。ほかに雑談・歌枠・ゲーム（ホラー系や『ゼルダの伝説』シリーズなど）をこなし、晩酌しながらの雑談やお昼の「ごごまい」など、番組性のある枠も定期的に行っている<a class="wk-cite" href="#src-6">[6]</a>。</p>

                    <p>経歴をたどると、2021年3月19日に自己紹介動画を公開し、3月21日に初配信を行った<a class="wk-cite" href="#src-6">[6]</a>。登録者は初配信後1か月足らずで10万人に達し<a class="wk-cite" href="#src-30">[30]</a><a class="wk-cite" href="#src-3">[3]</a>、デビュー1か月後の5月には中国語の勉強枠を経て<a href="https://space.bilibili.com/1900434152" target="_blank" rel="noopener">bilibili</a>へ進出、中国人ファンの獲得にも成功している<a class="wk-cite" href="#src-1">[1]</a>。2022年には<a href="https://vtuberfesjapan.jp/" target="_blank" rel="noopener">VTuber Fes Japan</a> 2022のアンバサダーに就任し<a class="wk-cite" href="#src-3">[3]</a>、同年5月に始動した「恋乃夜まい3D化支援プロジェクト！」は目標300万円に対し809万円を集め<a class="wk-cite" href="#src-8">[8]</a>、2023年6月に3Dモデルが披露された<a class="wk-cite" href="#src-3">[3]</a>。新衣装の公開時はトレンド入りするなど、話題性も高い<a class="wk-cite" href="#src-1">[1]</a>。</p>

                    <p>所属は、デビュー時のプロプロプロダクション2期生から、2023年3月のグループ再編でめるれっとへ<a class="wk-cite" href="#src-1">[1]</a>。2025年7月17日、恋乃夜まいを<strong>0期生 兼 コンテンツプロデューサー</strong>としてVTuber事務所「<strong><a href="https://vkano.jp/" target="_blank" rel="noopener">ぶいカノ</a></strong>」が設立され、移籍した<a class="wk-cite" href="#src-2">[2]</a>。Vカノのロゴのハートマークには「まいの色」が使われていることを配信で明かしている<a class="wk-cite" href="#src-28">[28]</a>。設立を語った配信では、自身の夢を「概念になること」だと明かし、ぶいカノの設立はそれを叶える大きな一歩と振り返っている<a class="wk-cite" href="#src-6">[6]</a>（<a href="https://www.youtube.com/live/mcJIUXlAkQU" target="_blank" rel="noopener">『新事務所「ぶいカノ」設立について』</a>）。現在は同社の0期生として配信活動を続けると同時に、コンテンツプロデューサーとして後輩タレントの育成・プロデュースも担っている<a class="wk-cite" href="#src-2">[2]</a>。2026年10月時点で登録者は約29.8万人<a class="wk-cite" href="#src-30">[30]</a>で、収録されたアーカイブは約820本・総配信時間は2,000時間以上に及ぶ<a class="wk-cite" href="#src-32">[32]</a>。</p>
                </section>

                <section class="wk-section" id="history">
                    <h2>経歴</h2>
                    <ul class="wk-history">
                        <li><b>2021年3月</b> — プロプロプロダクションのオーディションに選ばれ活動を開始<a class="wk-cite" href="#src-3">[3]</a>。19日に初動画を公開し、21日に初配信、28日に初のASMR配信を行う（<a href="https://www.youtube.com/watch?v=jlOfNgTe0p0" target="_blank" rel="noopener">配信アーカイブ</a>）<a class="wk-cite" href="#src-6">[6]</a>。</li>
                        <li><b>4月</b> — 21日、デビュー1か月でチャンネル登録者10万人を突破<a class="wk-cite" href="#src-30">[30]</a><a class="wk-cite" href="#src-3">[3]</a>。</li>
                        <li><b>5月</b> — 13日に<a href="https://space.bilibili.com/1900434152" target="_blank" rel="noopener">bilibili</a>チャンネルを開設し、翌14日に登録10万人を突破<a class="wk-cite" href="#src-3">[3]</a>。</li>
                        <li><b>9月</b> — ASMR機材を3DioからKU100へ切り替え、高音質配信の基盤を整える<a class="wk-cite" href="#src-1">[1]</a>。</li>
                        <li><b>10月</b> — 13日、『マナシスリフレイン』正式サービス開始に伴うタイアップ企画に参加<a class="wk-cite" href="#src-3">[3]</a>。</li>
                        <li><b>12月</b> — 27日、チャンネル登録者20万人を突破<a class="wk-cite" href="#src-3">[3]</a>。</li>
                        <li><b>2022年3月</b> — 12日、<a href="https://vtuberfesjapan.jp/" target="_blank" rel="noopener">VTuber Fes Japan 2022</a>のアンバサダーに就任<a class="wk-cite" href="#src-3">[3]</a>。</li>
                        <li><b>4月</b> — ファンクラブ「舞踏会」（Fanicon）を開設<a class="wk-cite" href="#src-3">[3]</a>。15日に渋谷モディでポップアップストアを開催<a class="wk-cite" href="#src-3">[3]</a>。29日・30日、VTuber Fes Japan 2022が幕張メッセで開催<a class="wk-cite" href="#src-3">[3]</a>。</li>
                        <li><b>5月</b> — YouTubeの誤BANでチャンネルが停止し、11日には「<a href="https://www.youtube.com/watch?v=8pqXDc6xkSI" target="_blank" rel="noopener">誤BANからの爆速復活</a>」と謳った配信で復帰を果たした<a class="wk-cite" href="#src-4">[4]</a>。16日、カプとれ×プロプロプロダクション2期生コラボが決定<a class="wk-cite" href="#src-3">[3]</a>。22日、<a href="https://camp-fire.jp/projects/512162/view" target="_blank" rel="noopener">CAMPFIRE</a>で「恋乃夜まい3D化支援プロジェクト！」を開始し、開始1時間で300万円の目標を達成<a class="wk-cite" href="#src-3">[3]</a><a class="wk-cite" href="#src-8">[8]</a>。</li>
                        <li><b>6月</b> — 3D化支援プロジェクトが終了し、最終調達額809万円。ストレッチゴール500万円の達成で新衣装の制作も決定した<a class="wk-cite" href="#src-8">[8]</a>。25日、ニコニコのスペシャル生放送『VTuberのあそびば〜ニコニコVパーク〜 Vの占い館 #3』に出演<a class="wk-cite" href="#src-15">[15]</a>。</li>
                        <li><b>7月</b> — チャンネルの総再生回数が累計1000万回を突破<a class="wk-cite" href="#src-3">[3]</a>。</li>
                        <li><b>8月</b> — 20日、1st新衣装をお披露目。「#恋乃夜まい新衣装」がトレンド入りした<a class="wk-cite" href="#src-1">[1]</a>。</li>
                        <li><b>11月</b> — 12日から20日までパセラリゾーツ×プロプロプロダクション「プロプロカフェ」に参加<a class="wk-cite" href="#src-3">[3]</a>。16日、プロプロプロダクション所属VTuber10名によるコンピレーション・カバーアルバム『PROPRISM』が発売され、星野源「喜劇」のカバーで参加<a class="wk-cite" href="#src-33">[33]</a>（サブスクリプション配信は12月23日に解禁<a class="wk-cite" href="#src-33">[33]</a>）。</li>
                        <li><b>12月</b> — 17日、録り下ろしASMRボイス搭載イヤフォンの予約販売が開始<a class="wk-cite" href="#src-11">[11]</a>。</li>
                        <li><b>2023年2月</b> — 18日、プロプロプロダクションとして『ひぐらしのなく頃に』同時視聴番組に出演（咲夜あずさ・白瀬あおい・猟奇ちゃきと）<a class="wk-cite" href="#src-3">[3]</a>。</li>
                        <li><b>3月</b> — 1日、プロプロプロダクションのグループ再編によりめるれっとへ移籍<a class="wk-cite" href="#src-1">[1]</a>。</li>
                        <li><b>5月</b> — 18日から6月7日にかけて渋谷・MAGNET by SHIBUYA109で開催されたVTuberイベント『渋谷をジャックせよ！』のアンバサダーを務め、6月3日に個人のリアルイベント回を開催<a class="wk-cite" href="#src-17">[17]</a>。</li>
                        <li><b>6月</b> — 18日、3Dお披露目配信を実施（歌唱・胸キュンセリフ企画・運動会・リアル膝枕ASMRなど）<a class="wk-cite" href="#src-31">[31]</a>。3Dモデルの制作はWonderful Works（メインモデラー：pfy）<a class="wk-cite" href="#src-8">[8]</a>。20日、ニコニコ公式番組『あつまれ！ばーちゃる！ Vol.7』に急遽代理（MC代打）として出演（<a href="https://live.nicovideo.jp/watch/lv341460582" target="_blank" rel="noopener">放送アーカイブ</a>）。</li>
                        <li><b>9月</b> — 21日、2年半記念配信で「まい母」が初登場し、母とのコラボを実施<a class="wk-cite" href="#src-6">[6]</a>（<a href="https://www.youtube.com/live/H8WDVT1VOcU" target="_blank" rel="noopener">配信アーカイブ</a>）。</li>
                        <li><b>10月</b> — 15日、2nd新衣装をお披露目<a class="wk-cite" href="#src-6">[6]</a>。24日から30日、SHIBUYA TSUTAYA（スクランブル交差点前店舗）で開催のVTuberイベント『V-Stage SHIBUYA TSUTAYA』に咲夜あずさと並んで出演<a class="wk-cite" href="#src-16">[16]</a>。</li>
                        <li><b>11月</b> — 18日、大阪・心斎橋の4会場で開催されたサーキットフェス『Osaka VTuberCircuit FES vol.2』に第一弾出演者として参加（めるれっと枠）<a class="wk-cite" href="#src-5">[5]</a>。</li>
                        <li><b>12月</b> — 縦長配信が実装され、雑談・ASMR配信に組み込まれる<a class="wk-cite" href="#src-1">[1]</a>。</li>
                        <li><b>2024年1月</b> — 6日、誕生日記念の3D配信「#恋乃夜まい誕生日デート」を開催（3D抱っこ・膝枕・カウントダウン）<a class="wk-cite" href="#src-6">[6]</a>。7日、お誕生日のスパチャ読みを実施<a class="wk-cite" href="#src-6">[6]</a>。8日、チャンネル登録者27万人を突破<a class="wk-cite" href="#src-30">[30]</a>。</li>
                        <li><b>3月</b> — ファンクラブをFaniconの「舞踏会」からPixiv Fanboxへ移行（Fanboxの活動記録は2024年3月〜）<a class="wk-cite" href="#src-7">[7]</a>。20日から21日に3周年記念配信を開催（カウントダウンASMR・スパチャお名前書き）<a class="wk-cite" href="#src-6">[6]</a>。29日、めるれっととしてタイトーオンラインクレーン（タイクレ）とのコラボプライズ展開<a class="wk-cite" href="#src-5">[5]</a>。</li>
                        <li><b>4月</b> — 5日、チャンネル登録者28万人を突破<a class="wk-cite" href="#src-30">[30]</a>。</li>
                        <li><b>7月</b> — 15日、メインチャンネルの退避先としてサブチャンネルを開設したことを配信で発表（<a href="https://www.youtube.com/watch?v=GFdbYwbicDs" target="_blank" rel="noopener">発表配信</a>・<a href="https://www.youtube.com/@koinoyamaisub" target="_blank" rel="noopener">サブチャンネル</a>）。</li>
                        <li><b>9月</b> — 17日、チャンネル登録者29万人を突破<a class="wk-cite" href="#src-30">[30]</a><a class="wk-cite" href="#src-18">[18]</a>。</li>
                        <li><b>2025年1月</b> — 11日、配信でプロフィールに関するクイズ企画を実施<a class="wk-cite" href="#src-6">[6]</a>。17日、誕生日配信「#まい誕生祭」を開催（光回線工事の都合で本来の1月7日から延期）<a class="wk-cite" href="#src-6">[6]</a>。23日、3rd新衣装をお披露目<a class="wk-cite" href="#src-6">[6]</a>。</li>
                        <li><b>3月</b> — 20日から23日にかけて、4周年記念配信「だーりんのお名前書き」を3日間開催<a class="wk-cite" href="#src-6">[6]</a>。</li>
                        <li><b>7月</b> — 17日、恋乃夜まいを0期生兼コンテンツプロデューサーとしてVTuber事務所「<a href="https://vkano.jp/" target="_blank" rel="noopener">ぶいカノ</a>」が設立され、移籍<a class="wk-cite" href="#src-2">[2]</a>。19日、ぶいカノのタレント「澄白レイ」がデビュー<a class="wk-cite" href="#src-2">[2]</a>。</li>
                        <li><b>9月</b> — 1日、澄白レイとのコラボ「#あましお」に出演<a class="wk-cite" href="#src-19">[19]</a>。6日、ぶいカノのタレント「休癒ゆい」がデビュー<a class="wk-cite" href="#src-2">[2]</a>。</li>
                        <li><b>2026年1月</b> — 3日、VTuber×ギャルゲーム『<a href="https://la-prima-stella.com/" target="_blank" rel="noopener">la Prima Stella（らぷすて）</a>』のダウンロード版販売が開始。実在VTuberをモチーフにした本作に「恋乃夜まい」名義のキャラクター（3年生・オカルト研究部）として登場している<a class="wk-cite" href="#src-21">[21]</a>（店頭先行販売は2025年12月30日〜31日）。23日、ぶいカノのタレント「荼楽庵みあび」がデビュー<a class="wk-cite" href="#src-2">[2]</a>。</li>
                        <li><b>2月</b> — 4日、5年越しにファンネームを正式に変更。旧「恋びと同盟」から新「<strong>だーりん（まいのだーりん）</strong>」へ<a class="wk-cite" href="#src-14">[14]</a>。14日、<a href="https://www.dlsite.com/maniax-touch/work/=/product_id/RJ01566347.html" target="_blank" rel="noopener">DLsite</a>でバレンタイン限定シチュエーションボイス「【ドMボイス】押しに弱い彼女をいじめたい。CV.恋乃夜まい」を発売（R18・サークルは「ぶいカノ」名義・自らがシナリオを書き下ろし）<a class="wk-cite" href="#src-9">[9]</a>。</li>
                        <li><b>3月</b> — 13日、ぶいカノのオーディション期間中に、音声配信アプリ「<a href="https://www.spooncast.net/jp/channel/317680759/tab/home" target="_blank" rel="noopener">Spoon</a>」で一度だけ配信を行う（チャンネルは現在も残存）<a class="wk-cite" href="#src-13">[13]</a>。</li>
                        <li><b>7月</b> — 11日、ぶいカノのタレント「焔鬼シャナ」がデビュー<a class="wk-cite" href="#src-2">[2]</a>。</li>
                        <li><b>8月</b> — 23日、ぶいカノのタレント「猫宮ふゆ」がリデビュー<a class="wk-cite" href="#src-2">[2]</a>。</li>
                        <li><b>9月</b> — 7日、<a class="wk-stream-pop" href="https://www.youtube.com/live/LuPA2fN2PJY" target="_blank" rel="noopener" data-title="【ASMR/代用マイク使用⚠】女神と悪女どっちが好き？💗【恋乃夜まい/ぶいカノ】耳かき 囁き Whisper" data-thumb="https://img.youtube.com/vi/LuPA2fN2PJY/hqdefault.jpg" data-channel="koinoyamai ch. 恋乃夜まい【ぶいカノ】">配信</a>で「<strong>思い出いっぱいな日</strong>」について語った。本人が「まいとだーりんの付き合った記念日」と位置づける日であり、「8月を記念日にしよう」と決めたと述べている<a class="wk-cite" href="#src-31">[31]</a>。17日、<strong>初のR18音声作品</strong>を<a href="https://www.dlsite.com/maniax/work/=/product_id/RJ01720281.html" target="_blank" rel="noopener">DLsite</a>で発売<a class="wk-cite" href="#src-10">[10]</a>。</li>
                        <li><b>10月</b> — 登録者約29.8万人<a class="wk-cite" href="#src-30">[30]</a>、収録アーカイブ約820本に到達（10月時点）<a class="wk-cite" href="#src-32">[32]</a>。</li>
                    </ul>
                </section>

                <section class="wk-section" id="person">
                    <h2>人物</h2>

                     <p>VTuberになることを決めたのは「毎日が同じでつまらない」という理由からで、プロプロプロダクションのオーディションに選ばれたことがきっかけになっている<a class="wk-cite" href="#src-3">[3]</a>。どこか艶を含んだ声質が特徴で、物腰は穏やか。相手を素直に褒めたり、嬉しさや恥ずかしさをそのまま言葉にしたりする率直な性格<a class="wk-cite" href="#src-1">[1]</a>。嫉妬心や独占欲を隠さず語る一方、近年は恋愛相談で嫉妬の種類や束縛の心理を分析的に解説する立場に回ることが増えている<a class="wk-cite" href="#src-22">[22]</a><a class="wk-cite" href="#src-23">[23]</a>。自身の「メンヘラ疑惑」の定義づけ<a class="wk-cite" href="#src-24">[24]</a>や、依存したがる傾向・孤独への不安、パーソナリティ障害や愛着障害の傾向の自覚についても配信で言語化している<a class="wk-cite" href="#src-19">[19]</a>。大きな挑戦になると緊張のあまり落ち着けなくなることも本人が明かしている<a class="wk-cite" href="#src-1">[1]</a>。2025年に事務所を設立してコンテンツプロデューサーとなって以降は後輩の面倒を見る立場になり、共演者から「真面目さやメンバーへの配慮」を評される場面もある<a class="wk-cite" href="#src-19">[19]</a>。「1年目は配信中に何度も泣いていた」が「現在は大人になった」と成長を語る場面もある<a class="wk-cite" href="#src-25">[25]</a>。</p>

                    <p>一人称は「まい」<a class="wk-cite" href="#src-31">[31]</a>、リスナーのことを「だーりん」と呼び<a class="wk-cite" href="#src-2">[2]</a>、配信開始時の挨拶は「こんまい！」、終了時は「おつゆゆ」<a class="wk-cite" href="#src-3">[3]</a>。「おつゆゆ」に公式な意味はない（本人曰く「可愛いから」）が、由来は中国語の配信で「ゆゆ」という謎の発音が爆笑を呼んだ流れであると語っている。中国語で「ゆ」は魚という意味だと語り<button type="button" class="wk-say" data-text="鱼" data-lang="zh-CN" aria-label="中国語「魚」の発音を再生"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3z"/><path fill="currentColor" d="M16.5 12a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4z"/><path d="M19 8.6a6.8 6.8 0 0 1 0 6.8" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg></button>、実際には終わりの挨拶ではリスナーから「おつ魚」と呼ばれていることもある<a class="wk-cite" href="#src-31">[31]</a>（<a href="https://www.youtube.com/watch?v=3ZMpmHoZp7U&amp;t=1831s" target="_blank" rel="noopener">2025年1月11日の配信</a> 30:31〜）。この終わりの挨拶は、配信後に合言葉をアーカイブ用へ切り替え忘れしないための合図であることもあると説明されている<a class="wk-cite" href="#src-31">[31]</a>。ASMRや囁きの配信では低めの声でゆっくり喋る<a class="wk-cite" href="#src-2">[2]</a>。</p>

                    <p>保育の資格を所持しており、ピアノが特技。趣味は謎解きやバチェラーの視聴で、好きなお酒はモーツァルトのチョコレートリキュール。ゲームは苦手な方だったが、好きになってきていると語っている<a class="wk-cite" href="#src-3">[3]</a>。猫を飼っており、以前は「てち」、今は「プディくん」と暮らしている。どちらもスコティッシュフォールドで、プディくんは「鼻が低くてまん丸いお顔」が好きなようだ<a class="wk-cite" href="#src-31">[31]</a>（<a href="https://www.youtube.com/live/Vb9rE7toZ-8" target="_blank" rel="noopener">2023年10月17日の配信</a>）。VTuberになってからは引っ越しを3回も経験している<a class="wk-cite" href="#src-31">[31]</a>。最近は<a href="https://ja.wikipedia.org/wiki/%E3%83%91%E3%83%9A%E3%83%83%E3%83%88%E3%82%B9%E3%83%B3%E3%82%B9%E3%83%B3" target="_blank" rel="noopener">パペットスンスン</a>にハマっている。</p>

                     <p>ADHD（注意欠如・多動症）と診断されており、自身の配信で公表している。2024年9月の29万人大感謝ASMR配信では「昔からADHDで文章読むの苦手だけど100点とか取ってた」と学生時代の努力のエピソードを語り、聞いた曲をそっくり再現する耳コピや脳が覚醒して眠れない夜については「ADHDのフル活用」と表現するなど、特性をユーモアを交えて話す場面がある<a class="wk-cite" href="#src-18">[18]</a>。2025年9月のコラボ配信では精神的な検査でオールクリアの結果とADHDとの診断を受けたことを明かし<a class="wk-cite" href="#src-19">[19]</a>、2026年4月には薬を飲まないという選択や、ADHDによる短期記憶の困難さについても語っている<a class="wk-cite" href="#src-20">[20]</a>。</p>

                </section>

                <section class="wk-section" id="costumes">
                    <h2>衣装</h2>

                    <div class="wk-card">
                        <h3>初期衣装（2021年3月〜）</h3>
                        <div class="wk-costume-gallery">
                            <figure class="wk-costume-item">
                                <a href="/wiki/初期衣装/3面図.webp"><img src="/wiki/初期衣装/3面図.webp" alt="初期衣装の設定資料・3面図" loading="lazy" decoding="async" /></a>
                                <figcaption>初期衣装の3面図</figcaption>
                            </figure>
                            <figure class="wk-costume-item">
                                <a href="https://vkano.jp/talent/koinoyamai/illust.png"><img src="https://vkano.jp/talent/koinoyamai/illust.png" alt="立ち絵" loading="lazy" decoding="async" /></a>
                                <figcaption>立ち絵</figcaption>
                            </figure>
                        </div>
                        <p>デビュー時からの衣装。黒のロングヘアーにパープルのツートンメッシュ、左目近くに泣きぼくろ、ピアスは右耳に2つ・左耳に1つという容姿はこの初期アバターの特徴として知られる<a class="wk-cite" href="#src-1">[1]</a><a class="wk-cite" href="#src-31">[31]</a>。</p>
                        <p>服装は、グレーのオフショルダーのリブニット＋黒のタイトミニスカート（紫のベルト・裾レース）に黒のボディハーネスを合わせ、その上に裏地が赤紫〜ピンクのグラデーションになった黒のロングローブ（背中の編み上げ、赤リボンと紫の宝石）を羽織る構成。足元は透け感のある黒ストッキング（左太ももにベルト、右脚にツタの装飾）と黒の編み上げヒール<a class="wk-cite" href="#src-31">[31]</a>。ASMRやゲーム配信では、ローブの装飾が画面に刺さるため、ローブを脱いだ軽装でいることが多い<a class="wk-cite" href="#src-31">[31]</a>。</p>
                        <div class="wk-video-list">
                            <div class="wk-video-card">
                                <a class="wk-video-thumb" href="https://www.youtube.com/watch?v=9_NKkfrQODc" target="_blank" rel="noopener" aria-label="初配信アーカイブをYouTubeで開く">
                                    <img src="https://i.ytimg.com/vi/9_NKkfrQODc/mqdefault.jpg" alt="" width="160" height="90" loading="lazy" decoding="async" />
                                </a>
                                <div class="wk-video-body">
                                    <a class="wk-video-title" href="https://www.youtube.com/watch?v=9_NKkfrQODc" target="_blank" rel="noopener"><b>【初配信】はじめまして！恋乃夜まいです♡【新人Vtuber】</b></a>
                                    <span>2021年3月21日・初配信（初期衣装でお披露目）<a class="wk-cite" href="#src-6">[6]</a></span>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div class="wk-card">
                        <h3>1st新衣装（2022年8月20日）</h3>
                        <div class="wk-costume-gallery">
                            <figure class="wk-costume-item">
                                <a href="/wiki/新衣装1/FbUYOhGaAAExoVV.webp"><img src="/wiki/新衣装1/FbUYOhGaAAExoVV.webp" alt="1st新衣装のディテール" loading="lazy" decoding="async" /></a>
                                <figcaption>新衣装のディテール</figcaption>
                            </figure>
                            <figure class="wk-costume-item">
                                <a href="/wiki/新衣装1/FbUYOhIagAARyQO.webp"><img src="/wiki/新衣装1/FbUYOhIagAARyQO.webp" alt="1st新衣装の3色バリエーション" loading="lazy" decoding="async" /></a>
                                <figcaption>新衣装の3色バリエーション</figcaption>
                            </figure>
                        </div>
                        <p>本人呼称は「ベビードール」。長い髪をポニーテールにまとめた、キャミソール型のワンピースである。制作はイラスト：MAIRO／Live2D：はちゃち<a class="wk-cite" href="#src-1">[1]</a>。胸元のリボンとバラ、サイドの透けレース、左肩紐のずり落ちが特徴で、お揃いのフリルガーターとTストラップヒールを合わせる<a class="wk-cite" href="#src-31">[31]</a>。当初は別案で迷走し、最終的にプロプロ社長に相談して決まったデザインで、左肩紐をずらすアイデアのみ本人の発案<a class="wk-cite" href="#src-31">[31]</a>。黒・白・グレーの3色切替があり、初期のロング髪との互換、ピアスの着脱、照れ顔・ハイライト消しの表情差分のほか、ファンクラブ限定のおへそ差分も用意された<a class="wk-cite" href="#src-31">[31]</a>。「#恋乃夜まい新衣装」がトレンド入りするなど話題を集めた<a class="wk-cite" href="#src-1">[1]</a>。お披露目はASMRでの「お披露目パーティー」で行っている（<a href="https://www.youtube.com/live/F2QbliQEkLA" target="_blank" rel="noopener">配信アーカイブ</a>）<a class="wk-cite" href="#src-6">[6]</a>。</p>
                        <p>配信中の字幕でもディテールが次々と語られており、リボンの多いスカート（<a href="https://www.youtube.com/watch?v=F2QbliQEkLA&t=2191s" target="_blank" rel="noopener">36:31</a>）、サイドから透けて見える紐（<a href="https://www.youtube.com/watch?v=F2QbliQEkLA&t=2406s" target="_blank" rel="noopener">40:06</a>）、ハイヒール（<a href="https://www.youtube.com/watch?v=F2QbliQEkLA&t=3625s" target="_blank" rel="noopener">60:25</a>）、ガーター（<a href="https://www.youtube.com/watch?v=F2QbliQEkLA&t=5494s" target="_blank" rel="noopener">91:34</a>）といったパーツを本人が紹介している<a class="wk-cite" href="#src-31">[31]</a>。</p>
                        <div class="wk-video-list">
                            <div class="wk-video-card">
                                <a class="wk-video-thumb" href="https://www.youtube.com/watch?v=F2QbliQEkLA" target="_blank" rel="noopener" aria-label="1st新衣装お披露目配信をYouTubeで開く">
                                    <img src="https://i.ytimg.com/vi/F2QbliQEkLA/mqdefault.jpg" alt="" width="160" height="90" loading="lazy" decoding="async" />
                                </a>
                                <div class="wk-video-body">
                                    <a class="wk-video-title" href="https://www.youtube.com/watch?v=F2QbliQEkLA" target="_blank" rel="noopener"><b>【＃恋乃夜まい新衣装】【ASMR】お披露目パーティー💗恋びと同盟のみんなずっと待っててくれてありがとう💗大好きだよ💗新衣装お披露目/newoutfit/KU100【恋乃夜まい/VTuber】</b></a>
                                    <span>2022年8月20日・「お披露目パーティー」（ASMR）<a class="wk-cite" href="#src-6">[6]</a></span>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div class="wk-card">
                        <h3>2nd新衣装（2023年10月15日）</h3>
                        <div class="wk-costume-gallery">
                            <figure class="wk-costume-item">
                                <a href="/wiki/新衣装2/上着着る.webp"><img src="/wiki/新衣装2/上着着る.webp" alt="2nd新衣装・コートを着た姿" loading="lazy" decoding="async" /></a>
                                <figcaption>コートを着た姿</figcaption>
                            </figure>
                            <figure class="wk-costume-item">
                                <a href="/wiki/新衣装2/上着羽織る.webp"><img src="/wiki/新衣装2/上着羽織る.webp" alt="2nd新衣装・コートを羽織った姿" loading="lazy" decoding="async" /></a>
                                <figcaption>コートを羽織った姿</figcaption>
                            </figure>
                            <figure class="wk-costume-item">
                                <a href="/wiki/新衣装2/上着なし.webp"><img src="/wiki/新衣装2/上着なし.webp" alt="新衣装・コートを脱いだ姿" loading="lazy" decoding="async" /></a>
                                <figcaption>コート脱ぎ</figcaption>
                            </figure>
                            <figure class="wk-costume-item">
                                <a href="/wiki/新衣装2/初期衣装との組合せ.webp"><img src="/wiki/新衣装2/初期衣装との組合せ.webp" alt="新衣装と初期衣装の組み合わせ" loading="lazy" decoding="async" /></a>
                                <figcaption>新衣装と初期衣装</figcaption>
                            </figure>
                        </div>
                        <p>CAMPFIRE「3D化支援プロジェクト」のストレッチゴール500万円達成で制作が決まった、冬のデート服<a class="wk-cite" href="#src-8">[8]</a>。制作はイラスト：MAIRO／Live2D：はちゃち<a class="wk-cite" href="#src-1">[1]</a>。本体は黒のホルターネック・肩出し長袖のタイトなロングワンピース（左脚にスリット、ウエストにリボン）に黒のショートブーツ。白のファーコートは「前を閉じる・肩掛け・脱ぐ」の3パターンの切り替えと「寒いよ」ポーズが付く<a class="wk-cite" href="#src-31">[31]</a>。ファンクラブ限定の過激な差分もある<a class="wk-cite" href="#src-31">[31]</a>。</p>
                        <p>お披露目もASMR配信で実施され（<a href="https://www.youtube.com/live/dre1nHDH148" target="_blank" rel="noopener">配信アーカイブ</a>）、2日後の17日には「新衣装で初めての昼雑談」を行った<a class="wk-cite" href="#src-31">[31]</a>。お披露目配信ではファンによる衣装予想コーナーが実施され、カーディガンにコートを描いた予想は「大正解」とされた（<a href="https://www.youtube.com/watch?v=dre1nHDH148&t=1098s" target="_blank" rel="noopener">18:18</a>）<a class="wk-cite" href="#src-31">[31]</a>。昼雑談では「インナーカラーが際立つ衣装」という視聴者の評を読み上げて喜んでいる（<a href="https://www.youtube.com/watch?v=Vb9rE7toZ-8&t=1287s" target="_blank" rel="noopener">21:27</a>）<a class="wk-cite" href="#src-31">[31]</a>。</p>
                        <p>さらにこの配信では、新衣装の髪型を「今までの衣装」と組み合わせられる仕様（初期衣装や「ベビードール」との組み合わせ）も発表されている（<a href="https://www.youtube.com/watch?v=dre1nHDH148&t=3971s" target="_blank" rel="noopener">66:11</a>）<a class="wk-cite" href="#src-31">[31]</a>。</p>
                        <div class="wk-video-list">
                            <div class="wk-video-card">
                                <a class="wk-video-thumb" href="https://www.youtube.com/watch?v=dre1nHDH148" target="_blank" rel="noopener" aria-label="2nd新衣装お披露目配信をYouTubeで開く">
                                    <img src="https://i.ytimg.com/vi/dre1nHDH148/mqdefault.jpg" alt="" width="160" height="90" loading="lazy" decoding="async" />
                                </a>
                                <div class="wk-video-body">
                                    <a class="wk-video-title" href="https://www.youtube.com/watch?v=dre1nHDH148" target="_blank" rel="noopener"><b>【 #恋乃夜まい新衣装 】新衣装お披露目。ASMR。可愛すぎてどうしよう！！！！！【恋乃夜まい/VTuber】</b></a>
                                    <span>2023年10月15日・新衣装お披露目配信<a class="wk-cite" href="#src-6">[6]</a></span>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div class="wk-card">
                        <h3>3rd新衣装（2025年1月23日）</h3>
                        <div class="wk-costume-gallery">
                            <figure class="wk-costume-item">
                                <a href="/wiki/新衣装3/標準.webp"><img src="/wiki/新衣装3/標準.webp" alt="3rd新衣装・標準スタイル" loading="lazy" decoding="async" /></a>
                                <figcaption>標準スタイル</figcaption>
                            </figure>
                            <figure class="wk-costume-item">
                                <a href="/wiki/新衣装3/胸出し.webp"><img src="/wiki/新衣装3/胸出し.webp" alt="3rd新衣装・胸出しスタイル" loading="lazy" decoding="async" /></a>
                                <figcaption>胸露出スタイル</figcaption>
                            </figure>
                        </div>
                        <p>コンセプトは「おうち用わんこ（子犬／まいぬ）」衣装。約1年半前に友人がデザイン案を考案し、2nd新衣装より先に制作が進んでいた<a class="wk-cite" href="#src-31">[31]</a>。制作はイラスト：MAIRO／Live2D：はちゃち<a class="wk-cite" href="#src-1">[1]</a>。「ドキドキ可愛いよ…」をキャッチコピーにしたお披露目配信で公開（<a href="https://www.youtube.com/live/H57owTotDiQ" target="_blank" rel="noopener">配信アーカイブ</a>）<a class="wk-cite" href="#src-31">[31]</a>。誕生日直後の配信日程で登場した<a class="wk-cite" href="#src-31">[31]</a>。</p>
                        <p>黒のもふもふベアトップ（ビジュー付き）＋もふもふのホットパンツ＋リストバンド＋白のガーター付き網タイツ＋スリッパという構成で、動く黒い垂れ犬耳、揺れる尻尾、ピンクの首輪とリードはいずれも着脱可能<a class="wk-cite" href="#src-31">[31]</a>。髪は三つ編みのおさげで、インナーカラーがピンク寄りに薄いのは「耳と尻尾を生やすのに髪の魔力を使ったため」という設定<a class="wk-cite" href="#src-31">[31]</a>。YouTubeのお披露目では胸元を引き上げて隠しており、本来の胸開きや脱衣系の差分は<a href="https://twitcasting.tv/c:koinoya_mai/movie/809744596" target="_blank" rel="noopener">ツイキャス（FANBOX限定配信）</a>で公開された<a class="wk-cite" href="#src-34">[34]</a>。</p>
                        <p>本人説明では、<strong>ホットパンツ仕様でスカートではなく「下から覗けない」絶対領域ガード付き</strong>（<a href="https://www.youtube.com/watch?v=H57owTotDiQ&t=4624s" target="_blank" rel="noopener">77:04</a>）、前髪のピンを外せる設計（<a href="https://www.youtube.com/watch?v=H57owTotDiQ&t=3185s" target="_blank" rel="noopener">53:05</a>）、腕にリードを持たせるパーツ（モデラーが頼みもしないのに追加し「正解」と喜んだ）、イヤリング着用、クロマキー素材づくり用のグリーンバック同梱（<a href="https://www.youtube.com/watch?v=H57owTotDiQ&t=3845s" target="_blank" rel="noopener">64:05</a>）などが明かされている<a class="wk-cite" href="#src-31">[31]</a>。予想コーナーでは透け感・露出度の高さも「めっちゃ露出度高め」と同意されている（<a href="https://www.youtube.com/watch?v=H57owTotDiQ&t=1136s" target="_blank" rel="noopener">18:56</a>）<a class="wk-cite" href="#src-31">[31]</a>。髪型は複数（おさげなど）に切り替え可能<a class="wk-cite" href="#src-31">[31]</a>。</p>
                        <div class="wk-video-list">
                            <div class="wk-video-card">
                                <a class="wk-video-thumb" href="https://www.youtube.com/watch?v=H57owTotDiQ" target="_blank" rel="noopener" aria-label="3rd新衣装お披露目配信をYouTubeで開く">
                                    <img src="https://i.ytimg.com/vi/H57owTotDiQ/mqdefault.jpg" alt="" width="160" height="90" loading="lazy" decoding="async" />
                                </a>
                                <div class="wk-video-body">
                                    <a class="wk-video-title" href="https://www.youtube.com/watch?v=H57owTotDiQ" target="_blank" rel="noopener"><b>【新衣装お披露目👗✨】ドキドキ可愛いよ…💖最後まで見てね🥰【#恋乃夜まい】KU100/Whispering/Japanese</b></a>
                                    <span>2025年1月23日・新衣装お披露目配信<a class="wk-cite" href="#src-6">[6]</a></span>
                                </div>
                            </div>
                        </div>
                    </div>

                    <div class="wk-card">
                        <h3>3Dモデル（2023年6月18日）</h3>
                        <div class="wk-costume-gallery">
                            <figure class="wk-costume-item">
                                <a href="/3dmai_big.webp"><img src="/3dmai.webp" alt="恋乃夜まいの3Dモデル" loading="lazy" decoding="async" /></a>
                                <figcaption>3Dモデル（初期衣装ベース）</figcaption>
                            </figure>
                        </div>
                        <p>2023年6月18日の3Dお披露目配信で初公開された3Dモデル。初期衣装がベースで、背中の大きなマントは着脱可能<a class="wk-cite" href="#src-31">[31]</a>。制作は株式会社Wonderful Works、メインモデラーはpfy氏が担当した<a class="wk-cite" href="#src-8">[8]</a>。お披露目配信では歌唱3曲（東京事変「女の子は誰でも」、RIP SLYME「楽園ベイベー」、椎名林檎「ギブス」）、胸キュンセリフ企画、運動会、リアル膝枕ASMRなどが行われた<a class="wk-cite" href="#src-31">[31]</a>。</p>
                        <div class="wk-video-list">
                            <div class="wk-video-card">
                                <a class="wk-video-thumb" href="https://www.youtube.com/watch?v=fA2E44rtsXM" target="_blank" rel="noopener" aria-label="3Dお披露目配信をYouTubeで開く">
                                    <img src="https://i.ytimg.com/vi/fA2E44rtsXM/mqdefault.jpg" alt="" width="160" height="90" loading="lazy" decoding="async" />
                                </a>
                                <div class="wk-video-body">
                                    <a class="wk-video-title" href="https://www.youtube.com/watch?v=fA2E44rtsXM" target="_blank" rel="noopener"><b>3Dお披露目配信</b></a>
                                    <span>2023年6月18日・3Dモデルお披露目（歌唱・ASMR企画など）<a class="wk-cite" href="#src-6">[6]</a></span>
                                </div>
                            </div>
                        </div>
                    </div>
                </section>

                <section class="wk-section" id="links">
                    <h2>外部リンク</h2>
                    <div class="wk-card">
                        <ul>
                            <li><a href="https://vkano.jp/" target="_blank" rel="noopener">ぶいカノ 公式サイト</a> ／ <a href="https://vkano.jp/talent/koinoyamai" target="_blank" rel="noopener">公式プロフィール</a></li>
                            <li><a href="https://www.youtube.com/@koinoyamaich" target="_blank" rel="noopener">YouTube @koinoyamaich</a></li>
                            <li><a href="https://twitter.com/koinoya_mai" target="_blank" rel="noopener">X（旧Twitter）@koinoya_mai</a></li>
                            <li><a href="https://www.twitch.tv/koinoya_mai" target="_blank" rel="noopener">Twitch</a> ／ <a href="https://twitcasting.tv/c:koinoya_mai" target="_blank" rel="noopener">TwitCasting</a></li>
                            <li><a href="https://koinoya-mai.fanbox.cc/" target="_blank" rel="noopener">Pixiv Fanbox</a>（ファンクラブ）</li>
                            <li><a href="https://space.bilibili.com/1900434152" target="_blank" rel="noopener">bilibili</a></li>
                            <li><a href="/archive/" target="_blank" rel="noopener">配信アーカイブ検索</a>（本サイト・字幕・コメントの全文検索）</li>
                        </ul>
                    </div>
                </section>

                <section class="wk-section" id="sources">
                    <h2>出典</h2>
                    <div class="wk-card">
                        <ol class="wk-sources">
                            <li id="src-1"><a href="https://dic.pixiv.net/a/%E6%81%8B%E4%B9%83%E5%A4%9C%E3%81%BE%E3%81%84" target="_blank" rel="noopener">ピクシブ百科事典「恋乃夜まい」</a>（CC BY-SA 3.0）— 年齢設定（旧・約20万歳の建前含む）・容姿・キャラデザ/モーション・旧ファンネーム「恋びと同盟」・KU100導入・新衣装・bilibili進出・マルチバイリンガル・人物像・ユニット・縦長配信</li>
                            <li id="src-2"><a href="https://vkano.jp/talent/koinoyamai" target="_blank" rel="noopener">ぶいカノ 公式プロフィール</a>（<a href="https://vkano.jp/" target="_blank" rel="noopener">vkano.jp</a>）・<a href="https://vkano.jp/news" target="_blank" rel="noopener">公式ニュース</a> — 所属・0期生兼コンテンツプロデューサー・設立日（2025年7月17日）・後輩タレントのデビュー（澄白レイ2025年7月19日・休癒ゆい2025年9月6日）・誕生日・身長・設定・決め台詞・だーりん・Fanboxリンク</li>
                            <li id="src-3"><a href="https://web.archive.org/web/20250219093404/https://ja.wikipedia.org/wiki/%E6%81%8B%E4%B9%83%E5%A4%9C%E3%81%BE%E3%81%84" target="_blank" rel="noopener">Wikipedia「恋乃夜まい」最終版（2025年1月26日・Wayback Machineアーカイブ・CC BY-SA 4.0）</a> — 志望動機・経歴の日付（10万人/20万人/bilibili/VTuber Fes/3D/単独ライブ）・タイアップ・趣味や特技・挨拶・ディスコグラフィ</li>
                            <li id="src-4"><a href="https://www.youtube.com/watch?v=8pqXDc6xkSI" target="_blank" rel="noopener">YouTube「【Minecraft】誤BANからの爆速復活！マイクラ💗/ゲーム【恋乃夜まい/Vtuber】」（2022年5月11日）</a> — YouTubeの誤BANからの復帰配信</li>
                            <li id="src-5"><a href="https://panora.tokyo/archives/82842" target="_blank" rel="noopener">PANORA「タイクレとコラボ」（2024年3月）</a>・<a href="https://panora.tokyo/archives/71128" target="_blank" rel="noopener">PANORA「Osaka VTuberCircuit FES vol.2」（2023年8月25日）</a> — タイクレコラボ・大阪サーキットフェスへの出演（11月18日開催・第一弾）</li>
                             <li id="src-6">本サイトの<a href="/archive/" target="_blank" rel="noopener">配信アーカイブ検索</a>・動画カタログ — 各動画の存在・公開日・タイトル（初配信日・初ASMR・記念配信・衣装お披露目等の日付と内容）</li>
                             <li id="src-30">本サイトの登録者数日次記録（2021年3月〜）— 登録者数推移・10万/27万/28万/29万人突破・29.8万人（2026年10月時点）</li>
                             <li id="src-31">本サイトの字幕・コメント全文検索・配信要約 — 配信内の発言引用（一人称・24万歳・記念日・おつゆゆ・衣装ディテール等）</li>
                             <li id="src-32">本サイトの集計統計（カテゴリ比率・収録本数・総配信時間）— ASMR最多約4割・主な活動・約820本・2,000時間以上</li>
                            <li id="src-7"><a href="https://web.archive.org/web/20240316073448/https://koinoya-mai.fanbox.cc/" target="_blank" rel="noopener">Wayback Machine</a>（koinoya-mai.fanbox.cc 最初の記録 2024年3月16日／fanicon.net/fancommunities/4401 は2022年から記録）— ファンクラブのFanicon「舞踏会」からPixiv Fanboxへの移行時期</li>
                             <li id="src-8"><a href="https://camp-fire.jp/projects/512162/view" target="_blank" rel="noopener">CAMPFIRE「恋乃夜まい3D化支援プロジェクト！」</a> — 開始1時間で300万円達成・最終調達額809万円・ストレッチゴール500万円達成（新衣装制作決定）・3Dモデル制作：株式会社Wonderful Works（メインモデラー：pfy）</li>
                            <li id="src-9"><a href="https://www.dlsite.com/maniax-touch/work/=/product_id/RJ01566347.html" target="_blank" rel="noopener">DLsite「【ドMボイス】押しに弱い彼女をいじめたい。CV.恋乃夜まい」（2026年2月14日発売・R18）</a> — サークル「ぶいカノ」名義のシチュエーションボイス販売</li>
                            <li id="src-10"><a href="https://www.dlsite.com/maniax/work/=/product_id/RJ01720281.html" target="_blank" rel="noopener">DLsite「【総フォロワー90万VTuberの初R18♡】高嶺の花と社内SEXで連続絶頂…！」（2026年9月17日発売・R18）</a> — 初のR18音声作品（サークル名義「恋乃夜まい」）</li>
                            <li id="src-11"><a href="https://prtimes.jp/main/html/rd/p/000000233.000013188.html" target="_blank" rel="noopener">PR TIMES（2022年12月17日）「録り下ろしASMRボイス搭載イヤフォン予約販売開始」</a> — イヤフォン商品化</li>
                            <li id="src-12"><a href="https://x.com/koinoya_mai" target="_blank" rel="noopener">X（旧Twitter）@koinoya_mai プロフィール</a> — 現行のハッシュタグ（#dear_mai ／ #koinoyart ／ #濃いのやまい）・名表記「恋乃夜まい💗🥄ぶいカノ」（2026年10月時点）</li>
                            <li id="src-13"><a href="https://www.spooncast.net/jp/channel/317680759/tab/home" target="_blank" rel="noopener">Spoonチャンネル（恋乃夜まい）</a> — 2026年3月13日に行った一度だけのSpoon配信（ぶいカノオーディション期間中・日付は本人説による・チャンネルは残存）</li>
                            <li id="src-14"><a href="https://x.com/koinoya_mai/status/2018885351734210859" target="_blank" rel="noopener">X告知（2026年2月4日）「ファンネームを5年越しに正式に変更」</a> — 新ファンネーム「だーりん（まいのだーりん）」。旧名は<a href="https://x.com/koinoya_mai/status/2019018655603024130" target="_blank" rel="noopener">同日のリプライ</a>で「恋びと同盟」と明かす</li>
                            <li id="src-15"><a href="https://x.com/koinoya_mai/status/1540535651481026561" target="_blank" rel="noopener">本人X『Vの占い館 #3』出演告知（2022年6月25日）</a> — ニコニコのスペシャル生放送への出演</li>
                            <li id="src-16"><a href="https://x.com/VSTAGE143658/status/1714597203837153660" target="_blank" rel="noopener">V-STAGE公式X『V-Stage SHIBUYA TSUTAYA』情報解禁（2023年10月18日）</a> — 2023年10月24日〜30日のSHIBUYA TSUTAYA出演（出演者8名に恋乃夜まい・咲夜あずさ）</li>
                             <li id="src-17"><a href="https://camp-fire.jp/projects/651357/view" target="_blank" rel="noopener">CAMPFIRE『渋谷をジャックせよ！ in MAGNET by SHIBUYA109』</a>・<a href="https://note.com/niicov/n/n54b00954c9e1" target="_blank" rel="noopener">niico現地レポート</a> — 2023年5月18日〜6月7日開催のアンバサダー12名に選出、6月3日12時〜恋乃夜まい回</li>
                             <li id="src-18"><a href="https://www.youtube.com/watch?v=0uc7vSzGwkM" target="_blank" rel="noopener">YouTube「【ASMR/KU100】💗酔って甘えるお姉さん💗29万人大感謝💗【恋乃夜まい/VTuber】」（2024年9月18日）</a> — 「昔からADHDで文章読むの苦手だけど100点とか取ってた」過去・「文章の読解力がない」という診断結果（小学校の頃から）・耳コピと「ADHDのフル活用」で脳が覚醒し眠れないエピソード</li>
                             <li id="src-19"><a href="https://www.youtube.com/watch?v=QRtpQKK5NhU" target="_blank" rel="noopener">YouTube「【#あましお】いーーっぱい食べさせてほしい！！💗【澄白レイ×恋乃夜まい】」（2025年9月1日）</a> — 精神的な検査がオールクリアで、ADHDと診断されたことを明かす</li>
                             <li id="src-20"><a href="https://www.youtube.com/watch?v=sCMCNiXpgtQ" target="_blank" rel="noopener">YouTube「【ごごまい！】お昼だから一緒にのびのびしようーーー！！！！！💗【恋乃夜まい/ぶいカノ】雑談 VTuber マシュマロ」（2026年4月14日）</a> — 薬を飲まないという選択・ADHDによる短期記憶の困難さ</li>
                             <li id="src-21"><a href="https://la-prima-stella.com/" target="_blank" rel="noopener">ギャルゲーム『la Prima Stella（らぷすて）』公式サイト</a>（キャラクター一覧に「恋乃夜まい」掲載）・<a href="https://x.com/LaPuSute/status/2007421692168286445" target="_blank" rel="noopener">公式X「らぷすて販売開始」告知（2026年1月3日）</a> — VTuber×ギャルゲーム。3年生・オカルト研究部のキャラクターとして恋乃夜まいが登場。店頭販売は2025年12月30日〜31日、DL版は2026年1月3日開始</li>
                             <li id="src-22"><a href="https://www.youtube.com/watch?v=Dmq8ovjSBqs" target="_blank" rel="noopener">YouTube「【 ごごまい 】ざつだんゆったり～～💗【#shorts 恋乃夜まい VTuber】」（2024年7月16日）</a> — 嫉妬の種類の分類・独占欲と恋人への束縛の違い・嫉妬を誘発する行為への対応解説</li>
                             <li id="src-23"><a href="https://www.youtube.com/watch?v=la5wq7TF0gk" target="_blank" rel="noopener">YouTube「【ごごまい】まいとゆるっとおしゃべりタイム☀️初見さん大歓迎💕【恋乃夜まい】VTuber 雑談」（2025年3月18日）</a> — 激しい束縛は相手への不安・自己不信・投影から生まれると分析し助言</li>
                             <li id="src-24"><a href="https://www.youtube.com/watch?v=lb1C_43yNqg" target="_blank" rel="noopener">YouTube「【晩酌ASMR】愛されすぎて困っちゃう？💗【恋乃夜まい/ぶいカノ】雑談 初見歓迎 囁き KU100」（2026年3月10日）</a> — 自身のメンヘラ疑惑の定義・印象</li>
                             <li id="src-25"><a href="https://www.youtube.com/watch?v=8KpzInlfARk" target="_blank" rel="noopener">YouTube「【夜のごごまい】きてきてきてきてきて！！💗【恋乃夜まい/Vtuber】雑談/お姉さん」（2025年8月9日）</a> — 1年目は配信中に何度も泣いていた・現在は大人になったと成長を語る</li>
                             <li id="src-26"><a href="https://www.youtube.com/watch?v=-gkbRIo0qmk" target="_blank" rel="noopener">YouTube「【ごごまい！】お昼は元気いっぱいまいの声～～！！💗【恋乃夜まい/VTuber】雑談 初見歓迎」（2026年1月20日）</a> — イメージカラーは「赤紫」ではなく「ラズベリー」だと訂正</li>
                             <li id="src-27"><a href="https://www.youtube.com/watch?v=O4wJVJXsUps" target="_blank" rel="noopener">YouTube「【ごごまい】おはようだけでも言いに来て💗【恋乃夜まい/Vtuber】」（2025年7月30日）</a> — 配信中のMBTIはINFP-A（仲介者型）</li>
                             <li id="src-28"><a href="https://www.youtube.com/watch?v=SfojWp7W4d4" target="_blank" rel="noopener">YouTube「【ごごまい】雑談がいっちばん面白いよね💗【恋乃夜まい/Vtuber】」（2025年7月19日）</a> — Vカノのロゴのハートマークには「まいの色」が使われていると明かす</li>
                             <li id="src-33"><a href="https://chet.com/news/publishing/1658/" target="_blank" rel="noopener">CHET Group「プロプロプロダクション所属のVTuber10名によるコンピレーションアルバム『PROPRISM』のサブスクリプションを解禁！」</a>（2022年12月22日）— 『PROPRISM』は所属VTuber10名によるコンピレーション・カバーアルバム（2022年11月16日発売、12月23日にサブスク解禁）</li>
                            <li id="src-34"><a href="https://twitcasting.tv/c:koinoya_mai/movie/809744596" target="_blank" rel="noopener">ツイキャス（FANBOX限定配信）</a> — 3rd新衣装の本来の胸開き・脱衣系差分の公開</li>
                            <li id="src-29"><a href="https://www.youtube.com/watch?v=hwrXnwKtHDw" target="_blank" rel="noopener">YouTube「【ごごまい！】久しぶりになっちゃった；；；；💗マシュマロ/雑談/VTuber【恋乃夜まい/ぶいカノ】」（2026年9月1日）</a> — 「まいの血液型知っている？」の問いかけに視聴者の「同じO」へ「あ、同じ。うん。Oなんだけどさ」と肯定（字幕では「王」と誤変換）</li>
                         </ol>
                        <p class="wk-src-note">
                            本ページはファンによる非公式の整理であり、公式情報ではありません。
                            統計値は記載時点のもので、それ以降に変動している可能性があります。
                            ピクシブ百科事典・Wikipediaはクリエイティブ・コモンズ表示-継承ライセンス（CC BY-SA）で公開されています。
                        </p>
                    </div>
                </section>

            </div>
        </div>
    </main>

    <div id="footer-slot">
        <?php include __DIR__ . '/footer.php'; ?>
    </div>

    <!-- 画像ポップアップ（メディアアーカイブ／通知履歴と共通の #media-lightbox） -->
    <div class="media-lightbox" id="media-lightbox">
        <button class="media-lightbox-close" id="lightbox-close" aria-label="閉じる">&times;</button>
        <div class="media-lightbox-content" id="lightbox-content"></div>
    </div>

    <script src="/js/wiki.js?v=<?= @filemtime(__DIR__ . '/js/wiki.js') ?: time(); ?>" defer></script>
</body>

</html>
