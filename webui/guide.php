<?php
// 静的化済み（脱 PHP 移行中）。本文は webui/pages/guide.html、生成物は webui/guide.html
// （scripts/build/render-pages.mjs が生成）。nginx の向き先を guide.html へ切り替えたら本ファイルは削除する。
readfile(__DIR__ . '/guide.html');
