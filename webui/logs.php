<?php
// 静的化済み（脱 PHP 移行中）。本文は webui/pages/logs.html（更新履歴は webui/updatelogs.json）、生成物は webui/logs.html
// （scripts/build/render-pages.mjs が生成）。nginx の向き先を logs.html へ切り替えたら本ファイルは削除する。
readfile(__DIR__ . '/logs.html');
