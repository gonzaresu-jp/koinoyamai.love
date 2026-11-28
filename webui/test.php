<?php
// 静的化済み（脱 PHP 移行中）。本文は webui/pages/test.html、生成物は webui/test.html
// （scripts/build/render-pages.mjs が生成）。nginx の向き先を test.html へ切り替えたら本ファイルは削除する。
readfile(__DIR__ . '/test.html');
