// routes/deploy-hook.js - GitHub webhook で自動デプロイを即時起動する受け口
//
// POST /api/hooks/github-deploy
//   GitHub の push webhook を受け、署名検証を通ったら scripts/ops/deploy-trigger.sh を
//   detached で起動して即座に 202 を返す。実際の配置（CI ゲート・staging 先行・smoke・
//   ロールバック）は従来どおり auto-deploy.sh が担い、deploy-trigger.sh は「対象コミットが
//   本番に載るまで auto-deploy.sh を繰り返し呼ぶ」だけをする。cron（5 分）の自動デプロイは
//   バックストップとして残る（webhook が届かなくても遅れて必ず反映される）。
//
// セキュリティ:
//   - DEPLOY_HOOK_SECRET が .env に無い環境（staging 等）では常に 404（存在を明かさない）
//   - X-Hub-Signature-256 を生ボディ（req.rawBody）で HMAC-SHA256 検証し、timingSafeEqual で比較
//   - push イベント・main ブランチ・対象リポジトリ・40 桁 hex の after 以外は起動しない
//   - 署名が違う場合は理由を返さず 404（検証方法を漏らさない）
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const REPO_ROOT = path.join(__dirname, "..");
const EXPECTED_REPO = process.env.DEPLOY_HOOK_REPO || "gonzaresu-jp/koinoyamai.love";

/**
 * deploy-trigger.sh に渡す環境変数（許可リスト）。API プロセスの環境（PORT=8080 / NODE_ENV=production /
 * 本番 .env の値 / pm2 --update-env で残った AUTO_DEPLOY_SELF_COPY=1 など）は渡さない。
 * 渡すと auto-deploy.sh が本物を一時コピーと誤認して消したり（2026-11-29 実事故）、
 * `pm2 restart <app> --update-env` で staging API・ワーカーへ PORT などが移ったりする。
 */
const CHILD_ENV_ALLOW = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG"];
function childEnv(env) {
  const out = {};
  for (const k of CHILD_ENV_ALLOW) if (typeof env[k] === "string") out[k] = env[k];
  return out;
}

/**
 * deploy-trigger.sh の起動コマンド。`setsid -f` で API（pm2 管理）のプロセスツリーから完全に切り離す。
 * pm2 は restart 時に対象プロセスの子孫をまとめて終了させる（tree-kill）ため、API の子のまま
 * auto-deploy.sh が `pm2 restart mai-push-api` を実行すると、デプロイ自身が途中で殺される
 * （2026-11-29: 本番を更新した直後に止まり、完了の記録が残らず cron の再実行待ちになった）。
 * `setsid -f` は fork してから新しいセッションで実行し、親（setsid）はすぐ終わるので、
 * deploy-trigger は init に引き取られ、API の子孫ではなくなる。
 */
function triggerCommand(sha) {
  return ["setsid", ["-f", "bash", path.join(REPO_ROOT, "scripts", "ops", "deploy-trigger.sh"), sha]];
}

function signatureValid(secret, rawBody, header) {
  if (typeof header !== "string" || !header.startsWith("sha256=")) return false;
  const provided = header.slice("sha256=".length);
  const expected = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (providedBuf.length !== expectedBuf.length) return false;
  try {
    return crypto.timingSafeEqual(providedBuf, expectedBuf);
  } catch {
    return false;
  }
}

function register(app) {
  app.post("/api/hooks/github-deploy", (req, res) => {
    const secret = process.env.DEPLOY_HOOK_SECRET;
    if (!secret) return res.status(404).json({ error: "not found" });

    const raw = typeof req.rawBody === "string" ? req.rawBody : "";
    if (!signatureValid(secret, raw, req.get("x-hub-signature-256"))) {
      return res.status(404).json({ error: "not found" });
    }

    const event = req.get("x-github-event") || "";
    if (event === "ping") return res.json({ ok: true, ping: true });
    if (event !== "push") return res.status(202).json({ accepted: false, reason: "event ignored" });

    const body = req.body || {};
    if (body.ref !== "refs/heads/main") return res.status(202).json({ accepted: false, reason: "branch ignored" });
    if (!body.repository || body.repository.full_name !== EXPECTED_REPO) {
      return res.status(202).json({ accepted: false, reason: "repository ignored" });
    }
    const sha = typeof body.after === "string" ? body.after : "";
    if (!/^[0-9a-f]{40}$/.test(sha) || /^0+$/.test(sha)) {
      return res.status(202).json({ accepted: false, reason: "no head commit" });
    }

    // デプロイでこの API プロセス自体も再起動されるため、応答を返してから切り離して起動する。
    // ログは logs/deploy-trigger.log（auto-deploy.sh 自身のログは logs/auto-deploy.log）。
    try {
      fs.mkdirSync(path.join(REPO_ROOT, "logs"), { recursive: true });
      const logFd = fs.openSync(path.join(REPO_ROOT, "logs", "deploy-trigger.log"), "a");
      const [cmd, args] = triggerCommand(sha);
      const child = spawn(cmd, args, {
        cwd: REPO_ROOT,
        env: childEnv(process.env),
        detached: true,
        stdio: ["ignore", logFd, logFd],
      });
      // setsid が無い等の起動失敗は非同期の 'error' イベントになる。ハンドラが無いと API ごと落ちるため受ける
      child.on("error", (e) => console.error("[deploy-hook] deploy-trigger spawn error:", e && e.message));
      child.unref();
      fs.closeSync(logFd);
    } catch (e) {
      console.error("[deploy-hook] failed to spawn deploy-trigger:", e && e.message);
      return res.status(500).json({ error: "spawn failed" });
    }
    return res.status(202).json({ accepted: true, sha });
  });
}

module.exports = { register, childEnv, triggerCommand };
