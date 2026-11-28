<?php
// 静的化済み（脱 PHP 移行中）。本文は webui/pages/status.html、生成物は webui/status.html
// （scripts/build/render-pages.mjs が生成）。nginx の向き先を status.html へ切り替えたら本ファイルは削除する。
readfile(__DIR__ . '/status.html');
