/**
 * Sansan 名刺取り込みの起動の中身（Azure Functions 非依存・試験用に分けた）。
 * 呼び先: https://portal.esco-duct.com/api/crm/sansan-sync （GET・CRON_SECRET の Bearer）。
 * 起動の登録は src/functions-off/sansanSync.js。本体の判定はポータル側（app/api/crm/sansan-sync/route.ts）が持つ。
 *
 * ログ・通知に出すのは HTTP の状態と件数（.github/workflows/sansan-sync.yml の jq と同じ項目）だけ。
 * 応答の本文・名刺の内容・例外の本文・トークンの値は出さない。
 */

const SANSAN_SYNC_URL = "https://portal.esco-duct.com/api/crm/sansan-sync";

// 1 回の呼び出しの待ち上限（ミリ秒）。根拠:
//  - 受け口は maxDuration=60 秒で動き、自分で時間切れを数えて done:false と nextPageToken を返す設計
//    （route.ts・modules/crm/server/sansan.ts の時間予算）。通常 60 秒前後で返る。
//  - Azure App Service の front-end は 230 秒（Linux 240 秒）で応答が無いと切る。その前に自分で諦める余裕を
//    含めて 120 秒にする（GitHub 版の curl は上限なしだった）。
const REQUEST_TIMEOUT_MS = 120_000;
// 1 回の実行（続きの呼び出しを含む全体）の上限。続き 5 回 × 120 秒 = 600 秒まで伸びるのを防ぐ。
// 超えたら失敗として知らせる。注意: 60 秒前後かかる日は 4 回目が残り約 20 秒で切れ、実質 3 回前後（README 参照）。Teams への投稿（30 秒）はこの外。
const TOTAL_TIMEOUT_MS = 200_000;
// 続きの呼び出しを含めた最大回数。打ち切ったら失敗扱い。
const MAX_CALLS = 5;
// 受け口の既定の窓（約 30 時間）。続きの呼び出しでも同じ窓を使うため、起動時に 1 回だけ決めて全呼び出しに渡す。
const WINDOW_MS = 30 * 60 * 60 * 1000;

// ページトークン・オフセットは「記号の並びだけ」を通す（sansan-sync.yml の jq の t と同じ考え方）。
const TOKEN_OK = /^[A-Za-z0-9+/=_.-]{1,600}$/;

/** Sansan API の日時は "YYYY-MM-DDThh:mm:ssZ"（ミリ秒不可）。 */
function isoNoMs(ms) {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
}

/**
 * 応答本文から件数と状態だけを取り出す（本文そのものは返さない）。JSON でなければ空。
 * nextPageToken / nextPageOffset は続きの呼び出しの内部用で、ログには出さない。
 * @param {string} bodyText
 */
function parseBody(bodyText) {
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { counts: {}, nextPageToken: null, nextPageOffset: null };
  }
  if (!parsed || typeof parsed !== "object") return { counts: {}, nextPageToken: null, nextPageOffset: null };
  const counts = {};
  for (const key of ["ok", "configured", "done", "pages", "total", "created", "updated"]) {
    const v = parsed[key];
    if (Array.isArray(v)) counts[key] = v.length;
    else if (typeof v === "number" || typeof v === "boolean") counts[key] = v;
  }
  const tok = typeof parsed.nextPageToken === "string" && TOKEN_OK.test(parsed.nextPageToken) ? parsed.nextPageToken : null;
  const off = typeof parsed.nextPageOffset === "number" && Number.isInteger(parsed.nextPageOffset) && parsed.nextPageOffset >= 0
    ? parsed.nextPageOffset
    : null;
  return { counts, nextPageToken: tok, nextPageOffset: off };
}

/**
 * 1 回分の起動。依存（fetch・Teams 投稿・ログ・時計）は引数で受け取り、試験で差し替える。
 * @returns {Promise<{ status: number | null, outcome: "ok" | "http_error" | "app_error" | "timeout" | "total_timeout" | "network" | "too_many_pages" | "no_secret", calls: number }>}
 */
async function runSansanSync({
  env,
  fetchImpl,
  postCard,
  log,
  error,
  now = () => Date.now(),
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  totalTimeoutMs = TOTAL_TIMEOUT_MS,
  maxCalls = MAX_CALLS,
  url = SANSAN_SYNC_URL,
}) {
  const label = "sansan-sync";
  const cronSecret = env.CRON_SECRET;
  const webhookUrl = env.MONITORING_TEAMS_WEBHOOK_URL;

  if (!cronSecret) {
    // 合言葉が無いと毎朝黙って何もしなくなるため、要求は送らず、error で記録し、失敗として Teams へ 1 回知らせる（値は出さない）。
    error(`[${label}] CRON_SECRET is not set. No request was sent.`);
    if (webhookUrl) {
      const teamsStatus = await postCard(webhookUrl, {
        title: "🔴 devlop cron 失敗検知",
        body: "ワークフロー: `sansanSync (Azure Functions)`\n\n結論: failure (CRON_SECRET が未設定のため要求を送れません)",
      });
      log(`[${label}] Teams webhook post: HTTP ${teamsStatus}`);
    } else {
      log(`[${label}] MONITORING_TEAMS_WEBHOOK_URL is not set. Skipping notification.`);
    }
    return { status: null, outcome: "no_secret", calls: 0 };
  }

  const startedAt = now();
  const until = isoNoMs(startedAt);
  const since = isoNoMs(startedAt - WINDOW_MS);

  let status = 0;
  let outcome = "ok";
  let calls = 0;
  let token = null;
  let offset = null;
  let last = { counts: {} };
  let done = false;

  while (calls < maxCalls) {
    const remaining = totalTimeoutMs - (now() - startedAt);
    if (remaining <= 0) {
      outcome = "total_timeout";
      status = 0;
      break;
    }
    calls += 1;
    const q = new URLSearchParams({ since, until });
    if (token) q.set("pageToken", token);
    if (offset) q.set("pageOffset", String(offset));

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(requestTimeoutMs, remaining));
    let aborted = false;
    try {
      const res = await fetchImpl(`${url}?${q.toString()}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${cronSecret}` },
        signal: controller.signal,
      });
      status = res.status;
      // 本文は件数と続きの記号の取り出しにだけ使い、ログには出さない。
      last = parseBody(await res.text());
    } catch (err) {
      aborted = !!err && err.name === "AbortError";
      outcome = aborted ? "timeout" : "network";
      status = 0;
    } finally {
      clearTimeout(timer);
    }

    if (outcome === "timeout" || outcome === "network") {
      // 全体の残りで切れたなら全体の時間切れ、1 回の上限で切れたなら 1 回分の時間切れ。
      if (outcome === "timeout" && totalTimeoutMs - (now() - startedAt) <= 0) outcome = "total_timeout";
      log(`[${label}] call ${calls}: request ended without a response: ${outcome}`);
      break;
    }

    log(`[${label}] call ${calls}: HTTP status: ${status}`);
    log(`[${label}] call ${calls}: counts: ${JSON.stringify(last.counts)}`);

    if (status !== 200) {
      outcome = "http_error";
      break;
    }
    // ok が true の時だけ成功。本文が読めない・ok の欄が無い 200（途中の装置の HTML・空本文など）も失敗にする。
    if (last.counts.ok !== true) {
      outcome = "app_error";
      break;
    }
    // 注意: 受け口は SANSAN_API_KEY 未設定だと 200 で ok:false,configured:false を返す。依頼の定めどおり ok:false は失敗として知らせる
    // （本番は設定済みの前提。未設定になったら気づけるほうが安全）。
    if (last.counts.done === false) {
      if (!last.nextPageToken) {
        // 続きの記号が無い・読めない場合は続けられない。
        outcome = "app_error";
        break;
      }
      token = last.nextPageToken;
      offset = last.nextPageOffset;
      continue;
    }
    done = true;
    break;
  }

  if (!done && outcome === "ok") outcome = "too_many_pages";

  if (outcome === "ok") {
    log(`[${label}] Sansan sync completed (calls: ${calls}).`);
    return { status, outcome: "ok", calls };
  }

  const shown = status ? `HTTP ${status}` : outcome;
  error(`[${label}] Sansan sync failed: ${shown} (calls: ${calls})`);
  if (webhookUrl) {
    const word = {
      http_error: `HTTP ${status}`,
      app_error: "同期失敗(応答が ok:true でない・読めない・続きの記号なし)",
      timeout: "時間切れ(1 回の上限)",
      total_timeout: "時間切れ(全体の上限 200 秒)",
      network: "通信失敗",
      too_many_pages: `続きの呼び出しが ${maxCalls} 回で終わらず打ち切り`,
    }[outcome];
    const teamsStatus = await postCard(webhookUrl, {
      title: "🔴 devlop cron 失敗検知",
      body: `ワークフロー: \`sansanSync (Azure Functions)\`\n\n結論: failure (${word})`,
    });
    log(`[${label}] Teams webhook post: HTTP ${teamsStatus}`);
  } else {
    log(`[${label}] MONITORING_TEAMS_WEBHOOK_URL is not set. Skipping notification.`);
  }
  return { status, outcome, calls };
}

module.exports = {
  runSansanSync,
  parseBody,
  SANSAN_SYNC_URL,
  REQUEST_TIMEOUT_MS,
  TOTAL_TIMEOUT_MS,
  MAX_CALLS,
  WINDOW_MS,
};
