"use strict";

/**
 * 回帰テスト [21]: webui/*.php のインライン JS / イベントハンドラ 0 件を固定（CSP script-src  \self\' 準備）
 *
 * - HTML コメント（<!-- ... -->）を除去したうえで、
 *   1) src 属性を持たず type="application/ld+json" でもない <script> タグが 0 件であること
 *   2) onclick= / onload= / onerror= 等のインラインイベントハンドラが 0 件であること
 *   3) <style> 要素が 0 件であること（CSP style-src 強化の段階 1）
 * - webui/js/*.js が <style> 要素を動的生成しないこと（createElement('style') / "<style" 文字列）
 */

const fs = require("fs");
const path = require("path");

module.exports = {
  id: 21,
  async run(ctx) {
    const { ok, projectDir } = ctx;
    console.log("\n[21] webui/*.php のインライン JS / ハンドラ禁止（CSP 準備）");

    const webuiDir = path.join(projectDir, "webui");
    const targetFiles = [
      ...fs.readdirSync(webuiDir)
        .filter((f) => f.endsWith(".php") || f.endsWith(".html"))
        .sort()
        .map((f) => ({ label: "webui/" + f, fullPath: path.join(webuiDir, f) })),
      { label: "webui/mai-room/index.html", fullPath: path.join(webuiDir, "mai-room", "index.html") },
      { label: "admin/login.html", fullPath: path.join(projectDir, "admin", "login.html") },
    ].filter((x) => fs.existsSync(x.fullPath));

    const inlineScriptHits = [];
    const inlineHandlerHits = [];
    const inlineStyleElHits = [];
    const inlineStyleAttrHits = [];

    for (const { label: file, fullPath } of targetFiles) {
      const raw = fs.readFileSync(fullPath, "utf8");
      // HTML コメントを除去（コメントアウトされた旧スニペットを誤検出しないため）
      const noHtmlComments = raw.replace(/<!--[\s\S]*?-->/g, "");
      // PHP 行コメントを除去
      const cleaned = noHtmlComments.replace(/(^|[^:])\/\/[^\n]*/g, "$1");

      // <script ...> タグのうち src= も application/ld+json も持たないもの
      const scriptTags = cleaned.match(/<script\b[^>]*>/gi) || [];
      for (const tag of scriptTags) {
        if (!/\bsrc\s*=/i.test(tag) && !/application\/ld\+json/i.test(tag)) {
          inlineScriptHits.push(`${file}: ${tag}`);
        }
      }

      // <style> 要素およびインライン style="" 属性（CSP style-src-attr 'none' 準拠）
      if (/<style\b/i.test(cleaned)) inlineStyleElHits.push(file);
      if (/(?<![a-zA-Z0-9_-])style\s*=\s*["']/i.test(noHtmlComments)) inlineStyleAttrHits.push(file);

      // インラインイベントハンドラ
      const handlerMatches = cleaned.match(/\bon(?:click|load|error|change|submit|input|keydown|keyup|focus|blur|mouseover|mouseout)\s*=/gi) || [];
      for (const m of handlerMatches) {
        inlineHandlerHits.push(`${file}: ${m}`);
      }
    }

    ok("webui/*.php にインライン <script> が 0 件", inlineScriptHits.length === 0, inlineScriptHits.join(" | "));
    ok("webui/*.php にインラインイベントハンドラ（onclick/onload等）が 0 件", inlineHandlerHits.length === 0, inlineHandlerHits.join(" | "));
    ok("webui/*.php・admin/login.html に <style> 要素が 0 件", inlineStyleElHits.length === 0, inlineStyleElHits.join(" | "));
    ok("webui/*.html・webui/*.php・admin/login.html にインライン style 属性が 0 件", inlineStyleAttrHits.length === 0, inlineStyleAttrHits.join(" | "));

    // webui/js（ソース）・webui 直下（/chat.js 等）・webui/dist（ビルド成果物）を対象にする
    const jsFiles = ["js", ".", "dist"]
      .map((d) => path.join(webuiDir, d))
      .filter((d) => fs.existsSync(d))
      .flatMap((d) => fs.readdirSync(d).filter((f) => f.endsWith(".js")).map((f) => path.join(d, f)));
    const jsStyleHits = jsFiles
      .filter((f) => /createElement\(\s*['"`]style['"`]\s*\)|<style\b/i.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(projectDir, f));
    const jsInlineStyleAttrHits = jsFiles
      .filter((f) => /(?<![a-zA-Z0-9_-])style\s*=\s*["'`]|setAttribute\s*\(\s*["']style["']|\.style\.cssText\b/.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(projectDir, f));
    ok("webui の JS（js/・直下・dist/）が <style> 要素を動的生成しない", jsStyleHits.length === 0, jsStyleHits.join(" | "));
    ok("webui の JS（js/・直下・dist/）が style= / setAttribute('style') / cssText を使わない", jsInlineStyleAttrHits.length === 0, jsInlineStyleAttrHits.join(" | "));
    ok("webui/js/deferred-styles.js が存在する", fs.existsSync(path.join(webuiDir, "js", "deferred-styles.js")));

    const cspTmpl = fs.readFileSync(
      path.join(projectDir, "scripts", "nginx", "templates", "snippets", "mai-security-headers.conf.tmpl"),
      "utf8"
    );
    const cspLine = cspTmpl.split(/\r?\n/).find((l) => /^\s*add_header\s+Content-Security-Policy\b/.test(l)) || "";
    const scriptSrc = (cspLine.match(/script-src\s+([^;]+)/i) || [])[1] || "";
    ok("CSP script-src に 'unsafe-eval' が含まれない", Boolean(scriptSrc) && !scriptSrc.includes("'unsafe-eval'"), scriptSrc);
    ok("CSP script-src に 'unsafe-inline' が含まれない", Boolean(scriptSrc) && !scriptSrc.includes("'unsafe-inline'"), scriptSrc);

    const styleSrc = (cspLine.match(/style-src\s+([^;]+)/i) || [])[1] || "";
    const styleSrcElem = (cspLine.match(/style-src-elem\s+([^;]+)/i) || [])[1] || "";
    const styleSrcAttr = (cspLine.match(/style-src-attr\s+([^;]+)/i) || [])[1] || "";
    ok("CSP style-src が存在し 'unsafe-inline' を含まない", Boolean(styleSrc) && !styleSrc.includes("'unsafe-inline'"), styleSrc);
    ok("CSP style-src-elem が存在し 'unsafe-inline' を含まない", Boolean(styleSrcElem) && !styleSrcElem.includes("'unsafe-inline'"), styleSrcElem);
    ok("CSP style-src-attr が 'none' に設定されている", styleSrcAttr.trim() === "'none'", styleSrcAttr);

    // koinoyamai.love 以外のアプリ（<style> を持つ外部ビルド成果物）は ext-security-headers.conf を使い、
    // deploy.sh がそれを配置すること（配置漏れは nginx -t 失敗＝全停止につながる）
    const extSnippet = path.join(projectDir, "scripts", "nginx", "templates", "snippets", "ext-security-headers.conf.tmpl");
    const deploySh = fs.readFileSync(path.join(projectDir, "scripts", "nginx", "deploy.sh"), "utf8");
    ok("ext-security-headers.conf.tmpl が存在し deploy.sh の配置対象に含まれる",
      fs.existsSync(extSnippet) && /^\s*"snippets\/ext-security-headers\.conf"\s*$/m.test(deploySh));

    // 脱 PHP: 静的化済みページ（webui/pages/*.html）を nginx が .php へ流していないこと（本番 1717 と staging）
    const pagesDir = path.join(webuiDir, "pages");
    const staticNames = fs.existsSync(pagesDir) ? fs.readdirSync(pagesDir).filter((f) => f.endsWith(".html")).map((f) => f.slice(0, -5)) : [];
    const prodTmpl = fs.readFileSync(path.join(projectDir, "scripts", "nginx", "templates", "nginx.conf.tmpl"), "utf8");
    // （CSP と同じく「配信経路の固定」なのでここに置く。コメント行は除去してから検査する）
    const stripComments = (s) => s.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n");
    const prodIdx = prodTmpl.indexOf("server_name koinoyamai.love;");
    const prodSection = prodIdx >= 0 ? stripComments(prodTmpl.slice(prodIdx)) : "";
    const stgTmpl = stripComments(fs.readFileSync(path.join(projectDir, "scripts", "nginx", "templates", "mai-test.conf.tmpl"), "utf8"));
    const badRoute = [];
    if (!prodSection) badRoute.push("本番: server_name koinoyamai.love のブロックが見つからない");
    // 実行時ページ（meta.runtime。Node が <name>.html を書き出し、無ければ <name>.fallback.html）の URL
    const runtimeLoc = { index: { loc: "location = / \\{", url: "/" }, archive: { loc: "location /archive/ \\{", url: "/archive/" } };
    const isRuntime = (name) => /"runtime"\s*:/.test(fs.readFileSync(path.join(pagesDir, `${name}.html`), "utf8").split("-->")[0]);
    for (const name of staticNames) {
      for (const [label, conf] of [["本番", prodSection], ["staging", stgTmpl]]) {
        if (isRuntime(name)) {
          const rl = runtimeLoc[name];
          const block = rl ? (conf.match(new RegExp(`${rl.loc}([^}]*)\\}`)) || [])[1] || "" : "";
          if (!rl || !block.includes(`try_files /${name}.html /${name}.fallback.html =404;`) || /\.php/.test(block)
              || !block.includes("include /etc/nginx/snippets/mai-security-headers.conf;")) badRoute.push(`${label}:${name}（実行時ページ）`);
        } else if (["wave", "wiki"].includes(name)) {
          // URL が .php のページは完全一致 location で .html へ rewrite していること
          if (!new RegExp(`location = /${name}\\.php \\{ rewrite \\^ /${name}\\.html last; \\}`).test(conf)) badRoute.push(`${label}:${name}.php`);
        } else {
          // /<name>/ の location が try_files で生成物の .html へ向いていること（肯定チェック）
          const block = (conf.match(new RegExp(`location /${name}/ \\{([^}]*)\\}`)) || [])[1] || "";
          if (!new RegExp(`try_files \\$uri \\$uri/ /${name}\\.html;`).test(block) || /\.php/.test(block)) badRoute.push(`${label}:${name}`);
        }
      }
    }
    ok("静的化済みページを nginx が生成物の .html へ向けている（.php を通さない）", staticNames.length > 0 && badRoute.length === 0, badRoute.join(" | "));
    // 静的化済みページの .php 直リンク（wave / wiki 以外）は正規 URL へ 301（stub を消しても 404 にしない）
    const noRedirect = [];
    for (const name of staticNames.filter((x) => !["wave", "wiki"].includes(x))) {
      for (const [label, conf] of [["本番", prodSection], ["staging", stgTmpl]]) {
        const target = runtimeLoc[name] ? runtimeLoc[name].url : `/${name}/`;
        const re = new RegExp(`location = /${name}\\.php \\{ return 301 ${target.replace(/\//g, "\\/")}\\$is_args\\$args; \\}`);
        if (!re.test(conf)) noRedirect.push(`${label}:${name}.php`);
      }
    }
    ok("静的化済みページの .php 直リンクを正規 URL へ 301 している", staticNames.length > 0 && noRedirect.length === 0, noRedirect.join(" | "));
    // staging でも .html に本番と同じセキュリティヘッダ（CSP）を付けること（無いと server レベルの厳しい CSP で wave/test が壊れる）
    const stgHtmlLoc = (stgTmpl.match(/location ~\* \\\.html\$ \{([^}]*)\}/) || [])[1] || "";
    ok("staging の .html location がセキュリティヘッダのスニペットと noindex を付ける",
      /include \/etc\/nginx\/snippets\/mai-security-headers\.conf;/.test(stgHtmlLoc) && /X-Robots-Tag "noindex, nofollow"/.test(stgHtmlLoc));

    // server.js (Helmet) と nginx server ブロック（本番 1717 / staging）の CSP にも 'unsafe-inline' を残さない
    const serverJs = fs.readFileSync(path.join(projectDir, "server.js"), "utf8");
    const serverCspLine = serverJs.split(/\r?\n/).find((l) => l.includes("contentSecurityPolicy:")) || "";
    ok("server.js の Helmet CSP に 'unsafe-inline' が無く style-src-attr 'none' がある",
      Boolean(serverCspLine) && !serverCspLine.includes("unsafe-inline") && /"style-src-attr":\s*\[\s*"'none'"\s*\]/.test(serverCspLine),
      serverCspLine.trim().slice(0, 120));
    const vhostCspBad = [];
    for (const [label, conf] of [["本番", prodSection], ["staging", stgTmpl]]) {
      const lines = conf.split(/\r?\n/).filter((l) => /^\s*add_header\s+Content-Security-Policy\b/.test(l));
      for (const l of lines) {
        if (l.includes("'unsafe-inline'") || !l.includes("style-src-attr 'none'")) {
          vhostCspBad.push(`${label}: ${l.trim().slice(0, 100)}`);
        }
      }
    }
    ok("nginx テンプレート（本番・staging）の CSP に 'unsafe-inline' が無く style-src-attr 'none' がある",
      vhostCspBad.length === 0, vhostCspBad.join(" | "));

    // 旧 /info/ は /guide/ へ統合済み: /info・/info/・/info.php が /guide/ へ 301 リダイレクトしていること
    const infoRedirectsBad = [];
    for (const [label, conf] of [["本番", prodSection], ["staging", stgTmpl]]) {
      for (const [loc, re] of [
        ["location = /info", /location = \/info\s*\{[^}]*return 301 \/guide\/\$is_args\$args;/],
        ["location /info/", /location \/info\/\s*\{[^}]*return 301 \/guide\/\$is_args\$args;/],
        ["location = /info.php", /location = \/info\.php\s*\{[^}]*return 301 \/guide\/\$is_args\$args;/],
      ]) {
        if (!re.test(conf)) infoRedirectsBad.push(`${label}:${loc}`);
      }
    }
    ok("/info・/info/・/info.php を /guide/ へ 301 リダイレクトしている", infoRedirectsBad.length === 0, infoRedirectsBad.join(" | "));

    // 脱 PHP 完了: テンプレートに fastcgi（php-fpm）参照が残っていないこと（php-fpm は 2026-11-29 停止・disable）
    ok("nginx テンプレート（本番・staging）に fastcgi_pass が無い（.php$ は 404）",
      !/fastcgi_pass/.test(prodTmpl) && !/fastcgi_pass/.test(stgTmpl));
    // 検索語付き /archive/?q= は canonical に加えて nginx からも X-Robots-Tag noindex（JS 依存の回避。#158 レビュー指摘4）
    ok("?q= 付き /archive/ に nginx からも X-Robots-Tag noindex を出す",
      /map \$arg_q \$mai_archive_robots/.test(prodTmpl) &&
      /add_header X-Robots-Tag \$mai_archive_robots always;/.test(prodSection));

    // Permissions-Policy: /mai-room/ のみ camera=(self) を許可し、その他は camera=() を維持する（#338）
    const permMapMatch = prodTmpl.match(/map \$uri \$mai_permissions_policy\s*\{([^}]*)\}/);
    const permMapIdx = prodTmpl.indexOf("map $uri $mai_permissions_policy");
    const testIncIdx = prodTmpl.indexOf("include /etc/nginx/mai-test.conf;");
    const permEntries = (permMapMatch?.[1] || "")
      .split(/\r?\n/)
      .map((l) => l.replace(/#.*$/, "").trim())
      .filter(Boolean);
    const permCamAllow = permEntries.filter((l) => /camera=\(self\)/.test(l));
    const permDefaultOk = permEntries.some((l) => /^default\s+"geolocation=\(\), camera=\(\), microphone=\(\)";$/.test(l));
    const permMaiRoomOk = permEntries.length === 2 && permCamAllow.length === 1
      && /^~\^\/mai-room\(\/\|\$\)\s+"geolocation=\(\), camera=\(self\), microphone=\(\)";$/.test(permCamAllow[0]);
    const snippetPermOk = /^\s*add_header\s+Permissions-Policy\s+\$mai_permissions_policy\s+always;\s*$/m.test(cspTmpl);
    const prodServerPermLines = prodSection.split(/\r?\n/).filter((l) => /^\s*add_header\s+Permissions-Policy\b/.test(l));
    const prodServerPermOk = prodServerPermLines.length > 0 && prodServerPermLines.every((l) => /^\s*add_header\s+Permissions-Policy\s+\$mai_permissions_policy\s+always;\s*$/.test(l));
    ok("nginx Permissions-Policy は /mai-room/ のみ camera=(self) を許可し他は camera=() を維持する",
      permMapIdx !== -1 && testIncIdx !== -1 && permMapIdx < testIncIdx && permMaiRoomOk && permDefaultOk && snippetPermOk && prodServerPermOk,
      permEntries.join(" | "));

    const wavePhp = fs.readFileSync(path.join(webuiDir, "wave.html") /* 静的化済み: wave.php は生成物を返すだけ */, "utf8");
    const pixiIdx = wavePhp.indexOf("pixi.min.js");
    const unsafeEvalIdx = wavePhp.indexOf("@pixi/unsafe-eval@7.4.0");
    const wavePixiIdx = wavePhp.indexOf("wave-pixi.js");
    ok("wave（生成物 wave.html）が pixi.min.js 後・wave-pixi.js 前に @pixi/unsafe-eval@7.4.0 (SRI付き) を読み込む",
      pixiIdx !== -1 && unsafeEvalIdx > pixiIdx && wavePixiIdx > unsafeEvalIdx && /@pixi\/unsafe-eval@7\.4\.0[^\n]*integrity="sha384-/.test(wavePhp));
  },
};
