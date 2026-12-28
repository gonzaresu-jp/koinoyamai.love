/**
 * まいちゃん通知 不具合報告 Worker（https://koinoyamai.love/report/）
 *
 * 責務:
 *   - GET /report      -> /report/ へ 301 リダイレクト
 *   - GET /report/     -> ASSETS から index.html を取得し Turnstile 公開キーを meta へ埋め込む
 *   - GET /report/style.css, /report/app.js -> ASSETS から配信
 *   - POST /report/api/submit -> Origin・レート制限・ハニーポット・Turnstile・入力/画像検証のうえ
 *                               GitHub Issues（公開・連絡先/画像除外）と Discord Webhook（非公開・全項目）へ送信
 */

export const CATEGORIES = Object.freeze({
  notification: "通知が届かない・遅れる",
  display: "表示崩れ・動作不良",
  data: "配信情報・アーカイブの誤り",
  app: "Android / Windows アプリ",
  mai_room: "まいちゃんのお部屋",
  other: "その他・要望",
});

export const MAX_FILES = 2;
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_REQUEST_BYTES = 10 * 1024 * 1024;
const DISCORD_EMBED_COLOR = 0xb11e7c;

const SECURITY_HEADERS = Object.freeze({
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self' https://challenges.cloudflare.com",
    "frame-src https://challenges.cloudflare.com",
    "style-src 'self'",
    "style-src-attr 'none'",
    "img-src 'self'",
    "connect-src 'self' https://challenges.cloudflare.com",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "geolocation=(), camera=(), microphone=()",
});

function withSecurityHeaders(response, extraHeaders = {}) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    headers.set(k, v);
  }
  for (const [k, v] of Object.entries(extraHeaders)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonResponse(payload, status = 200) {
  return withSecurityHeaders(
    new Response(JSON.stringify(payload), {
      status,
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "Cache-Control": "no-store",
      },
    })
  );
}

export function sanitizeText(value, maxLen) {
  if (typeof value !== "string") return "";
  // NUL および改行(\n)・タブ(\t)以外の制御文字を除去
  const cleaned = value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();
  if (maxLen && cleaned.length > maxLen) {
    return cleaned.slice(0, maxLen);
  }
  return cleaned;
}

export function escapeHtmlAttr(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * バイナリ先頭のマジックバイトから画像形式を判定する（PNG / JPEG / WebP / GIF のみ許可）。
 * @param {Uint8Array} bytes
 * @returns {{ mime: string, ext: string } | null}
 */
export function detectImageType(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: "image/png", ext: "png" };
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }

  // WebP: RIFF .... WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: "image/webp", ext: "webp" };
  }

  // GIF: GIF87a or GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return { mime: "image/gif", ext: "gif" };
  }

  return null;
}

/**
 * テキスト項目と添付画像群を検証・正規化する。
 */
export async function validateReportPayload(fields, fileEntries = []) {
  const category = sanitizeText(fields?.category, 32);
  if (!Object.prototype.hasOwnProperty.call(CATEGORIES, category)) {
    return { ok: false, error: "カテゴリの選択が正しくありません。" };
  }

  const title = sanitizeText(fields?.title, 120);
  if (title.length < 3 || title.length > 100) {
    return { ok: false, error: "タイトルは 3〜100 文字で入力してください。" };
  }

  const description = sanitizeText(fields?.description, 3200);
  if (description.length < 10 || description.length > 3000) {
    return { ok: false, error: "不具合の詳細は 10〜3000 文字で入力してください。" };
  }

  const steps = sanitizeText(fields?.steps, 1600);
  if (steps.length > 1500) {
    return { ok: false, error: "再現手順は 1500 文字以内で入力してください。" };
  }

  const contact = sanitizeText(fields?.contact, 150);
  if (contact.length > 120) {
    return { ok: false, error: "連絡先は 120 文字以内で入力してください。" };
  }

  const diagnostics = sanitizeText(fields?.diagnostics, 2200);
  if (diagnostics.length > 2000) {
    return { ok: false, error: "環境情報が上限サイズを超えています。" };
  }

  const activeFiles = [];
  for (const entry of fileEntries) {
    if (!entry || typeof entry !== "object" || typeof entry.arrayBuffer !== "function") {
      continue;
    }
    const name = typeof entry.name === "string" ? entry.name : "";
    const size = Number(entry.size ?? 0);
    // 未選択の file input スロット（名前なし・0バイト）は無視
    if (size === 0 && !name) continue;
    activeFiles.push(entry);
  }

  if (activeFiles.length > MAX_FILES) {
    return { ok: false, error: `スクリーンショットの添付は最大 ${MAX_FILES} 枚までです。` };
  }

  const images = [];
  for (let i = 0; i < activeFiles.length; i++) {
    const entry = activeFiles[i];
    if (Number(entry.size) <= 0) {
      return { ok: false, error: "空の画像ファイルは添付できません。" };
    }
    if (Number(entry.size) > MAX_FILE_BYTES) {
      return { ok: false, error: "スクリーンショットは 1 枚あたり 4MB 以下にしてください。" };
    }
    const bytes = new Uint8Array(await entry.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_FILE_BYTES) {
      return { ok: false, error: "画像サイズが許可範囲外です（1〜4MB）。" };
    }
    const detected = detectImageType(bytes);
    if (!detected) {
      return {
        ok: false,
        error: "対応していない画像形式です（PNG / JPEG / WebP / GIF のみ添付できます）。",
      };
    }
    images.push({
      bytes,
      mime: detected.mime,
      ext: detected.ext,
      filename: `screenshot-${i + 1}.${detected.ext}`,
    });
  }

  return {
    ok: true,
    report: {
      category,
      categoryLabel: CATEGORIES[category],
      title,
      description,
      steps,
      contact,
      diagnostics,
    },
    images,
  };
}

function truncateField(text, max = 1000) {
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * 公開 GitHub Issues 用のペイロードを組み立てる。
 * 注意: 利用者の任意連絡先 (contact) や添付スクリーンショットは絶対にここへ含めない。
 */
export function buildGitHubIssuePayload(report, imageCount = 0) {
  const sections = [
    `## カテゴリ\n${report.categoryLabel}`,
    `## 内容\n${report.description}`,
  ];
  if (report.steps) {
    sections.push(`## 再現手順・発生状況\n${report.steps}`);
  }
  if (report.diagnostics) {
    sections.push(`## 環境情報（利用者同意の上で自動添付）\n\`\`\`\n${report.diagnostics}\n\`\`\``);
  }
  if (imageCount > 0) {
    sections.push(
      `## スクリーンショット\n※ ${imageCount} 枚の画像が添付されました（個人情報・映り込み保護のため公開 Issue には掲載せず、運営の非公開 Discord チャンネルのみで確認します）。`
    );
  }
  sections.push("---\n*まいちゃん通知 不具合報告フォーム（`/report/`）から自動起票*");

  return {
    title: `[不具合報告] ${report.categoryLabel}: ${report.title}`,
    body: sections.join("\n\n"),
    labels: ["bug", "user-report"],
  };
}

/**
 * 非公開 Discord Webhook 用の multipart FormData（Embed + スクリーンショット最大 2 枚）を組み立てる。
 */
export function buildDiscordFormData(report, images = [], issueUrl = "") {
  const fields = [
    { name: "カテゴリ", value: report.categoryLabel, inline: true },
    { name: "返信先・連絡先", value: report.contact || "（未入力）", inline: true },
  ];
  if (issueUrl) {
    fields.push({ name: "GitHub Issue", value: issueUrl, inline: false });
  }
  if (report.steps) {
    fields.push({ name: "再現手順", value: truncateField(report.steps, 1000), inline: false });
  }
  if (report.diagnostics) {
    fields.push({
      name: "環境情報",
      value: `\`\`\`\n${truncateField(report.diagnostics, 980)}\n\`\`\``,
      inline: false,
    });
  }
  if (images.length > 0) {
    fields.push({
      name: "添付画像",
      value: `${images.length} 枚（このメッセージに添付）`,
      inline: true,
    });
  }

  const embed = {
    title: truncateField(`[不具合報告] ${report.title}`, 250),
    description: truncateField(report.description, 3500),
    color: DISCORD_EMBED_COLOR,
    fields,
    timestamp: new Date().toISOString(),
  };

  const form = new FormData();
  form.append(
    "payload_json",
    JSON.stringify({
      username: "まいちゃん通知 不具合報告",
      allowed_mentions: { parse: [] },
      embeds: [embed],
    })
  );

  images.forEach((img, idx) => {
    const blob = new Blob([img.bytes], { type: img.mime });
    form.append(`files[${idx}]`, blob, img.filename);
  });

  return form;
}

export function isAllowedOrigin(request, requestUrl, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const allowed = String(env?.ALLOWED_ORIGINS || "https://koinoyamai.love")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowed.includes(parsed.origin)) return true;

  return (
    (requestUrl.hostname === "localhost" || requestUrl.hostname === "127.0.0.1") &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
  );
}

export async function verifyTurnstile(token, clientIp, env, fetchImpl) {
  const secret = String(env?.TURNSTILE_SECRET_KEY || "").trim();
  if (!secret) {
    return { ok: false, missingSecret: true, errorCodes: ["missing-secret"] };
  }
  if (!token) {
    return { ok: false, errorCodes: ["missing-input-response"] };
  }

  const body = new URLSearchParams({ secret, response: token });
  if (clientIp && clientIp !== "unknown") body.set("remoteip", clientIp);

  try {
    const res = await fetchImpl("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      return { ok: false, errorCodes: [`http-${res.status}`] };
    }
    const data = await res.json();
    const allowedHostnames = String(env?.TURNSTILE_ALLOWED_HOSTNAMES || "koinoyamai.love")
      .split(",")
      .map((hostname) => hostname.trim().toLowerCase())
      .filter(Boolean);
    const hostname = typeof data?.hostname === "string" ? data.hostname.trim().toLowerCase() : "";
    const errorCodes = Array.isArray(data?.["error-codes"]) ? data["error-codes"] : [];
    // 通常の検証失敗（success=false）は hostname を含まないことがあるため、Cloudflare の error-codes をそのまま返す。
    // hostname-mismatch は「検証自体は成功したが別ホストで発行されたトークン」のときだけ返す。
    if (!data?.success) {
      return { ok: false, hostname, errorCodes };
    }
    if (!allowedHostnames.includes(hostname)) {
      return { ok: false, hostname, errorCodes: ["hostname-mismatch"] };
    }
    return { ok: true, hostname, errorCodes };
  } catch (err) {
    return { ok: false, errorCodes: [err?.name === "TimeoutError" ? "timeout" : "network-error"] };
  }
}

async function readBodyWithinLimit(request, maxBytes) {
  if (!request.body) return { ok: true, bytes: new Uint8Array() };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, readError: true };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

async function createGitHubIssue(report, imageCount, env, fetchImpl) {
  const token = String(env?.GITHUB_TOKEN || "").trim();
  const repo = String(env?.GITHUB_REPO || "").trim();
  if (!token || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return { attempted: false, ok: false, issueUrl: "", issueNumber: null };
  }

  const payload = buildGitHubIssuePayload(report, imageCount);
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/issues`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
        "User-Agent": "koinoyamai-report-worker/1.0",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return { attempted: true, ok: false, status: res.status, issueUrl: "", issueNumber: null };
    }
    const created = await res.json();
    return {
      attempted: true,
      ok: true,
      issueUrl: typeof created?.html_url === "string" ? created.html_url : "",
      issueNumber: typeof created?.number === "number" ? created.number : null,
    };
  } catch {
    return { attempted: true, ok: false, issueUrl: "", issueNumber: null };
  }
}

async function sendDiscordWebhook(report, images, issueUrl, env, fetchImpl) {
  const webhookUrl = String(env?.DISCORD_WEBHOOK_URL || "").trim();
  if (!webhookUrl) {
    return { attempted: false, ok: false };
  }
  let parsed;
  try {
    parsed = new URL(webhookUrl);
  } catch {
    return { attempted: true, ok: false };
  }
  if (parsed.protocol !== "https:") {
    return { attempted: true, ok: false };
  }

  const form = buildDiscordFormData(report, images, issueUrl);
  try {
    const res = await fetchImpl(parsed.toString(), {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(10000),
    });
    return { attempted: true, ok: res.ok, status: res.status };
  } catch {
    return { attempted: true, ok: false };
  }
}

async function serveAsset(assetPath, request, env, extraHeaders = {}) {
  if (!env?.ASSETS || typeof env.ASSETS.fetch !== "function") {
    return withSecurityHeaders(new Response("Not Found", { status: 404 }));
  }
  const url = new URL(assetPath, new URL(request.url).origin);
  const res = await env.ASSETS.fetch(new Request(url.toString(), { method: "GET" }));
  return withSecurityHeaders(res, extraHeaders);
}

export async function handleRequest(request, env, _ctx, deps = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  const url = new URL(request.url);
  const { pathname } = url;

  // 正規 URL (/report/) への誘導
  if (pathname === "/report") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
    }
    const target = new URL("/report/", url.origin);
    target.search = url.search;
    return withSecurityHeaders(Response.redirect(target.toString(), 301));
  }

  if (pathname === "/report/") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
    }
    if (!env?.ASSETS || typeof env.ASSETS.fetch !== "function") {
      return withSecurityHeaders(new Response("Service Unavailable", { status: 503 }));
    }
    const indexUrl = new URL("/index.html", url.origin);
    const assetRes = await env.ASSETS.fetch(new Request(indexUrl.toString(), { method: "GET" }));
    if (!assetRes.ok) {
      return withSecurityHeaders(assetRes);
    }
    const rawSiteKey = String(env?.TURNSTILE_SITE_KEY || "").trim();
    const safeSiteKey = /^[A-Za-z0-9_-]{0,128}$/.test(rawSiteKey) ? rawSiteKey : "";
    const html = (await assetRes.text()).replace(
      "__TURNSTILE_SITE_KEY__",
      escapeHtmlAttr(safeSiteKey)
    );
    return withSecurityHeaders(
      new Response(request.method === "HEAD" ? null : html, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=UTF-8",
          "Cache-Control": "no-store",
        },
      })
    );
  }

  const staticAssetMap = {
    "/report/style.css": { file: "/style.css", cache: "public, max-age=300" },
    "/report/app.js": { file: "/app.js", cache: "public, max-age=300" },
    "/report/bg-blur.webp": { file: "/bg-blur.webp", cache: "public, max-age=86400" },
    "/report/icon.webp": { file: "/icon.webp", cache: "public, max-age=86400" },
  };
  if (Object.prototype.hasOwnProperty.call(staticAssetMap, pathname)) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
    }
    const entry = staticAssetMap[pathname];
    return serveAsset(entry.file, request, env, {
      "Cache-Control": entry.cache,
    });
  }

  if (pathname === "/report/api/submit") {
    if (request.method !== "POST") {
      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
    }

    if (!isAllowedOrigin(request, url, env)) {
      return jsonResponse({ ok: false, error: "不正な送信元からのリクエストです。" }, 403);
    }

    const contentLength = Number(request.headers.get("Content-Length") || 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
      return jsonResponse({ ok: false, error: "送信サイズが大きすぎます（最大 10MB）。" }, 413);
    }

    const clientIp =
      request.headers.get("CF-Connecting-IP") ||
      request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
      "unknown";

    if (env?.REPORT_RATE_LIMITER && typeof env.REPORT_RATE_LIMITER.limit === "function") {
      const rate = await env.REPORT_RATE_LIMITER.limit({ key: clientIp });
      if (!rate?.success) {
        return jsonResponse(
          { ok: false, error: "短時間に連続して送信されています。1分ほど待ってから再度お試しください。" },
          429
        );
      }
    }

    const body = await readBodyWithinLimit(request, MAX_REQUEST_BYTES);
    if (!body.ok) {
      return jsonResponse(
        { ok: false, error: body.readError ? "送信データの読み取りに失敗しました。" : "送信サイズが大きすぎます（最大 10MB）。" },
        body.readError ? 400 : 413
      );
    }

    let formData;
    try {
      formData = await new Request(request, { body: body.bytes }).formData();
    } catch {
      return jsonResponse({ ok: false, error: "フォームデータの読み取りに失敗しました。" }, 400);
    }

    // ハニーポット: Bot による自動入力は静かに受け流す
    const honeypot = sanitizeText(formData.get("website"), 200);
    if (honeypot) {
      return jsonResponse({ ok: true, id: crypto.randomUUID() }, 200);
    }

    const turnstileToken = sanitizeText(formData.get("cf-turnstile-response"), 4096);
    const turnstileResult = await verifyTurnstile(turnstileToken, clientIp, env, fetchImpl);
    if (turnstileResult.missingSecret) {
      console.error(JSON.stringify({ event: "turnstile_secret_missing" }));
      return jsonResponse(
        {
          ok: false,
          error: "送信設定の準備中です（Turnstile 未設定）。しばらくしてからお試しいただくか GitHub Issues をご利用ください。",
        },
        503
      );
    }
    if (!turnstileResult.ok) {
      return jsonResponse(
        { ok: false, error: "ロボット確認（Turnstile）に失敗しました。画面を再読み込みしてもう一度お試しください。" },
        400
      );
    }

    const fields = {
      category: formData.get("category"),
      title: formData.get("title"),
      description: formData.get("description"),
      steps: formData.get("steps"),
      contact: formData.get("contact"),
      diagnostics: formData.get("diagnostics"),
    };
    const fileEntries = formData.getAll("screenshots");

    const validated = await validateReportPayload(fields, fileEntries);
    if (!validated.ok) {
      return jsonResponse({ ok: false, error: validated.error }, 400);
    }

    // GitHub Issue を先に作成し、発行された URL を Discord 通知にも載せる
    const ghResult = await createGitHubIssue(
      validated.report,
      validated.images.length,
      env,
      fetchImpl
    );
    const discordResult = await sendDiscordWebhook(
      validated.report,
      validated.images,
      ghResult.issueUrl,
      env,
      fetchImpl
    );

    if (!ghResult.ok || !discordResult.ok) {
      const logEvent = {
        event: !ghResult.ok && !discordResult.ok ? "report_dispatch_failed" : "report_partial_failure",
        githubAttempted: ghResult.attempted,
        githubOk: ghResult.ok,
        githubStatus: ghResult.status ?? null,
        discordAttempted: discordResult.attempted,
        discordOk: discordResult.ok,
        discordStatus: discordResult.status ?? null,
      };
      if (!ghResult.ok && !discordResult.ok) {
        console.error(JSON.stringify(logEvent));
        return jsonResponse(
          {
            ok: false,
            error: "現在送信先サーバーとの通信に失敗しています。しばらくしてから再試行するか、GitHub Issues からご報告ください。",
          },
          502
        );
      }
      console.warn(JSON.stringify(logEvent));
    }

    return jsonResponse(
      {
        ok: true,
        id: crypto.randomUUID(),
        issueUrl: ghResult.ok ? ghResult.issueUrl : undefined,
        issueNumber: ghResult.ok ? ghResult.issueNumber : undefined,
      },
      200
    );
  }

  return withSecurityHeaders(new Response("Not Found", { status: 404 }));
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
