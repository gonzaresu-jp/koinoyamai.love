<?php
// 静的化済み（脱 PHP 移行中）。本文は webui/pages/info.html、生成物は webui/info.html
// （scripts/build/render-pages.mjs が生成）。nginx の /info/ を info.html へ向け替えたら本ファイルは削除する。
readfile(__DIR__ . '/info.html');
