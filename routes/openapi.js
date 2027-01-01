"use strict";

/**
 * 公開読み取り専用 API の OpenAPI 3.1.1 仕様（GET /api/openapi.json）
 *
 * 認証不要の公開読み取り専用 GET エンドポイントのみを掲載し、
 * 管理系・認証系・内部トリガ・通知送信・ユーザー個別設定 API は含めない。
 */

const BASE_URL = "https://koinoyamai.love";

function jsonResponse(description, schemaRefOrObj) {
  return {
    description,
    content: {
      "application/json": {
        schema: typeof schemaRefOrObj === "string"
          ? { $ref: `#/components/schemas/${schemaRefOrObj}` }
          : schemaRefOrObj,
      },
    },
  };
}

function queryParam(name, description, schema, required = false) {
  return { name, in: "query", required, description, schema };
}

function videoIdParam() {
  return {
    name: "id",
    in: "path",
    required: true,
    description: "YouTube 動画 ID（11 文字）",
    schema: { type: "string", pattern: "^[A-Za-z0-9_-]{11}$" },
  };
}

function buildOpenApiSpec() {
  const errResp = (desc) => jsonResponse(desc, "ErrorResponse");

  return {
    openapi: "3.1.1",
    info: {
      title: "まいちゃん通知 (koinoyamai.love) Public Read-Only API",
      version: "1.0.0",
      description:
        "VTuber「恋乃夜まい」非公式ファンサイト koinoyamai.love の認証不要・公開読み取り専用 API 仕様。配信アーカイブ検索、配信予定、通知履歴・統計、年別まとめ、開発予定を提供します。",
    },
    externalDocs: {
      description: "AI エージェント向け案内板 (llms.txt)",
      url: `${BASE_URL}/llms.txt`,
    },
    servers: [
      { url: BASE_URL, description: "Production" },
    ],
    tags: [
      { name: "Archive", description: "YouTube 配信アーカイブ検索・一覧・要約・流行語" },
      { name: "Events", description: "配信・投稿スケジュール" },
      { name: "Notifications", description: "通知履歴・統計・年別まとめ" },
      { name: "Shortcut", description: "iOS ショートカット・音声アシスタント向けの読み上げ API" },
      { name: "System", description: "ヘルスチェック" },
      { name: "Roadmap", description: "今後の開発予定（GitHub issue の roadmap ラベル。サーバーがキャッシュする）" },
    ],
    paths: {
      "/api/archive/videos": {
        get: {
          tags: ["Archive"],
          operationId: "listArchiveVideos",
          summary: "配信アーカイブ一覧を取得する",
          parameters: [
            queryParam("category", "カテゴリで絞り込む（例: ASMR, 雑談, Game, 歌枠）", { type: "string" }),
            queryParam("sort", "並び順", {
              type: "string",
              enum: [
                "stream_at_desc",
                "stream_at_asc",
                "view_desc",
                "like_desc",
                "duration_desc",
                "duration_asc",
                "size_desc",
                "size_asc",
              ],
              default: "stream_at_desc",
            }),
            queryParam("limit", "取得件数（既定 24 / 最大 500）", { type: "integer", minimum: 1, maximum: 500, default: 24 }),
            queryParam("offset", "オフセット（既定 0）", { type: "integer", minimum: 0, default: 0 }),
          ],
          responses: {
            200: jsonResponse("動画一覧", {
              type: "object",
              properties: {
                total: { type: "integer" },
                limit: { type: "integer" },
                offset: { type: "integer" },
                videos: { type: "array", items: { $ref: "#/components/schemas/VideoItem" } },
              },
            }),
            502: errResp("上流アーカイブ API 接続失敗"),
            503: errResp("上流アーカイブ API 一時利用不可"),
          },
        },
      },
      "/api/archive/search": {
        get: {
          tags: ["Archive"],
          operationId: "searchArchive",
          summary: "配信アーカイブのタイトル・文字起こし・コメント・チャットを全文検索する",
          description: "q または author のいずれか 1 つ以上の指定が必要です。",
          parameters: [
            queryParam("q", "検索キーワード（最大 100 文字）", { type: "string", maxLength: 100 }),
            queryParam("author", "ライブチャット投稿者名（最大 200 文字）", { type: "string", maxLength: 200 }),
            queryParam("mode", "検索方式（省略時は後方互換のため keyword。hybrid で全文×AI意味検索 RRF 統合）", {
              type: "string",
              enum: ["keyword", "semantic", "hybrid"],
              default: "keyword",
            }),
            queryParam("kind", "検索対象種別（all / title / transcript / comment / chat 等）", { type: "string" }),
            queryParam("category", "カテゴリフィルタ", { type: "string" }),
            queryParam("limit", "取得件数", { type: "integer", minimum: 1, maximum: 100 }),
            queryParam("offset", "オフセット", { type: "integer", minimum: 0 }),
          ],
          responses: {
            200: jsonResponse("検索結果", "ArchiveSearchResponse"),
            400: errResp("パラメータ不正"),
            502: errResp("上流アーカイブ API 接続失敗"),
            503: errResp("意味検索が利用不可の場合（mode=semantic 時）"),
            504: errResp("上流アーカイブ API タイムアウト"),
          },
        },
      },
      "/api/archive/authors": {
        get: {
          tags: ["Archive"],
          operationId: "listArchiveAuthors",
          summary: "チャット投稿者名の候補を取得する",
          parameters: [
            queryParam("q", "投稿者名の接頭辞（最大 100 文字）", { type: "string", maxLength: 100 }),
            queryParam("limit", "取得件数", { type: "integer", minimum: 1, maximum: 100 }),
          ],
          responses: {
            200: jsonResponse("投稿者一覧", { type: "object", additionalProperties: true }),
            400: errResp("パラメータ不正"),
          },
        },
      },
      "/api/archive/video/{id}": {
        get: {
          tags: ["Archive"],
          operationId: "getArchiveVideo",
          summary: "特定配信の詳細メタデータを取得する",
          parameters: [videoIdParam()],
          responses: {
            200: jsonResponse("動画詳細", "VideoItem"),
            400: errResp("video_id 不正"),
            404: errResp("動画が見つからない"),
          },
        },
      },
      "/api/archive/transcript/{id}": {
        get: {
          tags: ["Archive"],
          operationId: "getArchiveTranscriptStatus",
          summary: "特定配信の字幕有無と出自（whisper / youtube_auto）を取得する",
          parameters: [videoIdParam()],
          responses: {
            200: jsonResponse("字幕メタ情報", {
              type: "object",
              properties: {
                video_id: { type: "string" },
                has_transcript: { type: "boolean" },
                source: { type: ["string", "null"] },
              },
            }),
            400: errResp("video_id 不正"),
            504: errResp("上流アーカイブ API 接続失敗"),
          },
        },
      },
      "/api/archive/chapters/{id}": {
        get: {
          tags: ["Archive"],
          operationId: "getArchiveChapters",
          summary: "特定配信のチャプター（タイムスタンプ一覧）を取得する",
          parameters: [videoIdParam()],
          responses: {
            200: jsonResponse("チャプター情報", { type: "object", additionalProperties: true }),
            400: errResp("video_id 不正"),
            404: errResp("チャプターが見つからない"),
          },
        },
      },
      "/api/archive/minutes": {
        get: {
          tags: ["Archive"],
          operationId: "checkArchiveMinutesFlags",
          summary: "指定した動画 ID 群の要約有無フラグを取得する",
          parameters: [
            queryParam("ids", "カンマ区切りの YouTube 動画 ID 一覧", { type: "string" }),
          ],
          responses: {
            200: jsonResponse("要約有無マップ", {
              type: "object",
              properties: {
                flags: {
                  type: "object",
                  additionalProperties: {
                    type: "object",
                    properties: { has_minutes: { type: "boolean" } },
                  },
                },
              },
            }),
          },
        },
      },
      "/api/archive/minutes/{id}": {
        get: {
          tags: ["Archive"],
          operationId: "getArchiveMinutes",
          summary: "特定配信の時系列要約（5分チャンクごとのトピック・要約・事実）を取得する",
          parameters: [videoIdParam()],
          responses: {
            200: jsonResponse("配信要約", {
              type: "object",
              properties: {
                video_id: { type: "string" },
                title: { type: "string" },
                stream_date_jst: { type: "string" },
                count: { type: "integer" },
                segments: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      start_ms: { type: "integer" },
                      end_ms: { type: "integer" },
                      topic: { type: "string" },
                      summary: { type: "string" },
                      section: { type: "string" },
                      facts: { type: "array", items: { type: "string" } },
                      url: { type: "string" },
                    },
                  },
                },
              },
            }),
            400: errResp("video_id 不正"),
            404: errResp("要約が見つからない"),
          },
        },
      },
      "/api/archive/stats": {
        get: {
          tags: ["Archive"],
          operationId: "getArchiveStats",
          summary: "アーカイブ全体の統計・カテゴリ別件数を取得する",
          responses: {
            200: jsonResponse("アーカイブ統計", { type: "object", additionalProperties: true }),
          },
        },
      },
      "/api/archive/buzzwords": {
        get: {
          tags: ["Archive"],
          operationId: "getArchiveBuzzwords",
          summary: "配信文字起こしに基づく年別流行語を取得する",
          parameters: [
            queryParam("year", "対象年（YYYY。省略時は全利用可能年）", { type: "integer" }),
            queryParam("top", "上位件数（既定 100）", { type: "integer", minimum: 1, default: 100 }),
          ],
          responses: {
            200: jsonResponse("流行語データ", { type: "object", additionalProperties: true }),
          },
        },
      },
      "/api/events": {
        get: {
          tags: ["Events"],
          operationId: "listEvents",
          summary: "配信・動画投稿の予定一覧を取得する",
          parameters: [
            queryParam("from", "開始日時下限（ISO 8601）", { type: "string" }),
            queryParam("to", "開始日時上限（ISO 8601）", { type: "string" }),
            queryParam("platform", "プラットフォーム名（youtube / twitcasting / twitch 等）", { type: "string" }),
            queryParam("status", "ステータス（既定 scheduled。all で全件）", { type: "string", default: "scheduled" }),
            queryParam("limit", "取得件数（既定 50 / 最大 100）", { type: "integer", minimum: 1, maximum: 100, default: 50 }),
            queryParam("offset", "オフセット（既定 0）", { type: "integer", minimum: 0, default: 0 }),
          ],
          responses: {
            200: jsonResponse("予定一覧", {
              type: "object",
              properties: {
                items: { type: "array", items: { $ref: "#/components/schemas/EventItem" } },
                limit: { type: "integer" },
                offset: { type: "integer" },
                total: { type: "integer" },
              },
            }),
          },
        },
      },
      "/api/events/weekly": {
        get: {
          tags: ["Events"],
          operationId: "getWeeklyEvents",
          summary: "指定日を含む週（日曜〜土曜）の予定表と週間メッセージを取得する",
          parameters: [
            queryParam("date", "基準日（YYYY-MM-DD。省略時は当日）", { type: "string", format: "date" }),
          ],
          responses: {
            200: jsonResponse("週間スケジュール", { type: "object", additionalProperties: true }),
          },
        },
      },
      "/api/schedule.ics": {
        get: {
          tags: ["Events"],
          operationId: "getScheduleIcs",
          summary: "配信・投稿予定を RFC 5545 iCalendar (.ics) 形式で取得する",
          responses: {
            200: {
              description: "iCalendar フィード",
              content: {
                "text/calendar": { schema: { type: "string" } },
              },
            },
            304: { description: "Not Modified (ETag 一致時)" },
          },
        },
      },
      "/api/feed.xml": {
        get: {
          tags: ["Notifications"],
          operationId: "getNotificationFeedXml",
          summary: "最新の通知履歴を RSS 2.0 形式で取得する",
          parameters: [
            queryParam("platform", "プラットフォーム絞り込み（カンマ区切り、例: youtube,twitcasting,x）", { type: "string" }),
            queryParam("limit", "取得件数（既定 30 / 最大 100）", { type: "integer", minimum: 1, maximum: 100, default: 30 }),
          ],
          responses: {
            200: {
              description: "RSS 2.0 フィード",
              content: {
                "application/rss+xml": { schema: { type: "string" } },
              },
            },
            304: { description: "Not Modified (ETag 一致時)" },
          },
        },
      },
      "/api/events/rss": {
        get: {
          tags: ["Events"],
          operationId: "getEventsRss",
          summary: "直近・今後の予定を RSS 2.0 XML で取得する",
          parameters: [
            queryParam("limit", "取得件数（既定 20 / 最大 50）", { type: "integer", minimum: 1, maximum: 50, default: 20 }),
          ],
          responses: {
            200: {
              description: "RSS 2.0 フィード",
              content: {
                "application/rss+xml": { schema: { type: "string" } },
              },
            },
          },
        },
      },
      "/api/events/{id}": {
        get: {
          tags: ["Events"],
          operationId: "getEventById",
          summary: "予定 ID を指定して単一イベントを取得する",
          parameters: [
            { name: "id", in: "path", required: true, description: "予定 ID", schema: { type: "integer" } },
          ],
          responses: {
            200: jsonResponse("イベント詳細", "EventItem"),
            400: errResp("ID 不正"),
            404: errResp("イベントが見つからない"),
          },
        },
      },
      "/api/history": {
        get: {
          tags: ["Notifications"],
          operationId: "listNotificationHistory",
          summary: "配信・投稿通知の履歴を取得する",
          parameters: [
            queryParam("limit", "取得件数（既定 10 / 最大 100）", { type: "integer", minimum: 1, maximum: 100, default: 10 }),
            queryParam("offset", "オフセット（既定 0）", { type: "integer", minimum: 0, default: 0 }),
          ],
          responses: {
            200: jsonResponse("通知履歴", {
              type: "object",
              properties: {
                logs: { type: "array", items: { $ref: "#/components/schemas/HistoryLogItem" } },
                total: { type: "integer" },
                hasMore: { type: "boolean" },
              },
            }),
          },
        },
      },
      "/api/notifications/stats": {
        get: {
          tags: ["Notifications"],
          operationId: "getNotificationStats",
          summary: "通知のヒートマップ統計を取得する",
          parameters: [
            queryParam("years", "集計対象年数（既定 1）", { type: "integer", minimum: 1, default: 1 }),
          ],
          responses: {
            200: jsonResponse("通知統計", { type: "object", additionalProperties: true }),
          },
        },
      },
      "/api/notifications/stats/detail": {
        get: {
          tags: ["Notifications"],
          operationId: "getNotificationStatsDetail",
          summary: "月別・種別・曜日別・時間帯別の詳細通知統計を取得する",
          parameters: [
            queryParam("years", "直近 N 年（0 は全期間、既定 1、最大 20）", { type: "integer", minimum: 0, maximum: 20, default: 1 }),
            queryParam("year", "暦年（YYYY。指定時は years より優先）", { type: "integer", minimum: 2000, maximum: 2100 }),
          ],
          responses: {
            200: jsonResponse("詳細通知統計", { type: "object", additionalProperties: true }),
          },
        },
      },
      "/api/recap/{year}": {
        get: {
          tags: ["Notifications"],
          operationId: "getYearRecap",
          summary: "指定年の活動・アーカイブ・通知まとめデータを取得する",
          parameters: [
            { name: "year", in: "path", required: true, description: "対象年（4桁西暦）", schema: { type: "integer", minimum: 2000, maximum: 2100 } },
          ],
          responses: {
            200: jsonResponse("1年のまとめデータ", { type: "object", additionalProperties: true }),
            404: errResp("対象年が存在しない"),
          },
        },
      },
      "/api/shortcut": {
        get: {
          tags: ["Shortcut"],
          operationId: "getShortcutSpeech",
          summary: "次の配信予定と最新の配信を読み上げ向きの日本語テキストで取得する",
          description:
            "iOS ショートカット等の音声アシスタント向けエンドポイント。レスポンスは text/plain の読み上げ文です。q を指定するとアーカイブのハイブリッド検索（全文×AI要約）の結果を読み上げ文で返します。",
          parameters: [
            queryParam("q", "検索キーワード（最大 100 文字）。省略時は配信予定と最新配信を読み上げる", { type: "string", maxLength: 100 }),
          ],
          responses: {
            200: {
              description: "読み上げ用テキスト（text/plain）",
              content: {
                "text/plain": { schema: { type: "string" } },
              },
            },
            400: errResp("検索キーワードが長すぎる・配列で指定された場合"),
          },
        },
      },
      "/api/roadmap": {
        get: {
          tags: ["Roadmap"],
          operationId: "getRoadmap",
          summary: "今後の開発予定と完了した項目を取得する",
          description:
            "ラベル roadmap の GitHub issue と、各 issue の管理メンバーによるコメント（サニタイズ済み・返信関係 parentId 付き）を返す。open は予定（bug のみは既知の問題）、close は完了（bug のみは解消済み、直近 180 日・最大 30 件）。定期評価ログは含まない。GitHub に接続できないときは直前の内容を stale: true で返し、内容が一度も無いときは unavailable: true と空配列を返す。コメント取得のみ失敗した場合は前回キャッシュまたは空配列へフォールバックし commentsPartial: true を返す。",
          responses: {
            200: jsonResponse("開発予定", {
              type: "object",
              properties: {
                updatedAt: { type: ["string", "null"], format: "date-time" },
                stale: { type: "boolean" },
                unavailable: { type: "boolean" },
                commentsPartial: { type: "boolean" },
                label: { type: "string" },
                limits: { type: "object", additionalProperties: { type: "integer" } },
                planned: { type: "array", items: { $ref: "#/components/schemas/RoadmapItem" } },
                done: { type: "array", items: { $ref: "#/components/schemas/RoadmapItem" } },
                known: { type: "array", items: { $ref: "#/components/schemas/RoadmapItem" } },
                resolved: { type: "array", items: { $ref: "#/components/schemas/RoadmapItem" } },
              },
            }),
          },
        },
      },
      "/api/health": {
        get: {
          tags: ["System"],
          operationId: "getHealth",
          summary: "API サーバーの死活・稼働状態を取得する",
          responses: {
            200: jsonResponse("ヘルスステータス", {
              type: "object",
              properties: {
                status: { type: "string" },
                uptime: { type: "number" },
                port: { type: "integer" },
                node: { type: "string" },
                runtimePages: { type: "object", additionalProperties: { type: "string" } },
              },
            }),
          },
        },
      },
    },
    components: {
      schemas: {
        RoadmapComment: {
          type: "object",
          properties: {
            id: { type: "integer" },
            author: { type: "string" },
            body: { type: "string" },
            createdAt: { type: ["string", "null"], format: "date-time" },
            updatedAt: { type: ["string", "null"], format: "date-time" },
            url: { type: "string", format: "uri" },
            parentId: { type: ["integer", "null"] },
            replyRelation: { type: ["string", "null"], enum: ["link", "quote", "mention", null] },
          },
        },
        RoadmapItem: {
          type: "object",
          properties: {
            number: { type: "integer" },
            title: { type: "string" },
            url: { type: "string", format: "uri" },
            excerpt: { type: "string" },
            state: { type: "string", enum: ["open", "closed"] },
            updatedAt: { type: ["string", "null"] },
            closedAt: { type: ["string", "null"] },
            comments: { type: "array", items: { $ref: "#/components/schemas/RoadmapComment" } },
            commentsTruncated: { type: "boolean" },
            hiddenCommentCount: { type: "integer" },
          },
        },
        VideoItem: {
          type: "object",
          properties: {
            video_id: { type: "string", description: "YouTube 動画 ID" },
            title: { type: "string" },
            kind: { type: "string", description: "live_archive / upload 等" },
            availability: { type: "string" },
            stream_date_jst: { type: ["string", "null"] },
            stream_at_jst: { type: ["string", "null"] },
            duration_sec: { type: ["integer", "null"] },
            game_title: { type: ["string", "null"] },
            url: { type: "string", format: "uri" },
            view_count: { type: ["integer", "null"] },
            like_count: { type: ["integer", "null"] },
            categories: { type: "array", items: { type: "string" } },
            collaborators: { type: "array", items: { type: "string" } },
            has_minutes: { type: "boolean" },
            has_transcript: { type: "boolean" },
            transcript_source: { type: ["string", "null"] },
            has_chapters: { type: "boolean" },
          },
        },
        ArchiveSearchResponse: {
          type: "object",
          properties: {
            query: { type: "string" },
            mode: { type: "string", enum: ["keyword", "semantic", "hybrid"] },
            effective_mode: { type: "string", enum: ["keyword", "semantic", "hybrid"] },
            fallback: { type: "boolean" },
            semantic_status: { type: "string" },
            partial: {
              type: "boolean",
              description: "一部種別がソフトデッドライン超過・障害で未完了の途中応答のとき true",
            },
            pending_kinds: {
              type: "array",
              description: "partial=true のとき未完了だった検索種別",
              items: { type: "string", enum: ["title", "comment", "transcript", "chat"] },
            },
            total: { type: "integer" },
            semantic: {
              type: "array",
              description: "hybrid / semantic 指定時の AI 要約セグメント意味検索ヒット",
              items: { type: "object", additionalProperties: true },
            },
            hits: {
              type: "array",
              items: { type: "object", additionalProperties: true },
            },
          },
          additionalProperties: true,
        },
        EventItem: {
          type: "object",
          properties: {
            id: { type: "integer" },
            title: { type: "string" },
            start_time: { type: ["string", "null"] },
            end_time: { type: ["string", "null"] },
            url: { type: ["string", "null"] },
            thumbnail_url: { type: ["string", "null"] },
            platform: { type: "string" },
            event_type: { type: "string" },
            description: { type: ["string", "null"] },
            status: { type: "string" },
            time_period: { type: ["string", "null"] },
          },
        },
        HistoryLogItem: {
          type: "object",
          properties: {
            id: { type: "integer" },
            title: { type: ["string", "null"] },
            body: { type: ["string", "null"] },
            url: { type: ["string", "null"] },
            icon: { type: ["string", "null"] },
            image: { type: ["string", "null"] },
            platform: { type: "string" },
            status: { type: "string" },
            timestamp: { type: "integer", description: "UNIX 秒" },
            media_url: { type: ["string", "null"] },
            media_type: { type: ["string", "null"] },
          },
        },
        ErrorResponse: {
          type: "object",
          properties: {
            error: { type: "string" },
            detail: { type: "string" },
          },
          required: ["error"],
        },
      },
    },
  };
}

let cachedSpecJson = null;

function register(app) {
  app.get("/api/openapi.json", (req, res) => {
    if (!cachedSpecJson) {
      cachedSpecJson = JSON.stringify(buildOpenApiSpec(), null, 2);
    }
    res.set("Content-Type", "application/openapi+json; charset=utf-8");
    res.set("Access-Control-Allow-Origin", "*");
    return res.send(cachedSpecJson);
  });
}

module.exports = { register, buildOpenApiSpec };
