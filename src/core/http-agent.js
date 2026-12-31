'use strict';

// 共有 keep-alive エージェント（2026-12-31 DS-Lite ポート枯渇対策）
//
// 自宅回線が transix DS-Lite（IPv4 ポート 1024 本を家全体で共有）になり、
// ポーリングのたびに新規 TCP 接続を作ると、閉じた後もしばらく残る NAT
// 割り当てを積み上げてしまう。Twitch（2 秒間隔）と TwitCasting（5 秒間隔）
// だけで毎分 42 本の新規接続になっていた。
//
// axios の httpsAgent にこれを渡すと接続を使い回すので、ポーリング間隔を
// 変えずに新規ポート消費をほぼゼロにできる。maxSockets は同時接続の上限で、
// 暴走時に接続が無制限に増えることも防ぐ。

const http = require('http');
const https = require('https');

const AGENT_OPTIONS = {
  keepAlive: true,
  keepAliveMsecs: 30 * 1000,
  maxSockets: 4,
  timeout: 60 * 1000,
};

const httpAgent = new http.Agent(AGENT_OPTIONS);
const httpsAgent = new https.Agent(AGENT_OPTIONS);

module.exports = { httpAgent, httpsAgent, AGENT_OPTIONS };
