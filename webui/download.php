<?php
// 静的化済み（脱 PHP 移行中）。本文は webui/pages/download.html（版・サイズは webui/dl/*.json）、生成物は webui/download.html
// （scripts/build/render-pages.mjs が生成）。nginx の向き先を download.html へ切り替えたら本ファイルは削除する。
readfile(__DIR__ . '/download.html');
