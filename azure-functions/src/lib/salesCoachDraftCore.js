/**
 * 営業コーチの「AIの指示の下書き」起動の中身（Azure Functions 非依存・試験用に分けた）。
 * 呼び先: https://portal.esco-duct.com/api/sales/coach-draft （CRON_SECRET の Bearer）。
 * 起動の登録は src/functions/salesCoachDraft.js。本体の判定はポータル側が持つ（modules/sales/server/coachDraft.ts）。
 *
 * ログ・通知に出すのは HTTP の状態と件数（jq と同じ項目）だけ。応答の本文・人の名前・例外の本文は出さない。
 */

const COACH_DRAFT_URL = "https://portal.esco-duct.com/api/sales/coach-draft";

// 待ち時間の上限（ミリ秒）。根拠:
//  - Azure App Service の front-end は 230 秒（Linux 240 秒）で応答が無いと切る（Learn「Web request times out in Azure App Service」）。
//    その前に自分側で諦めて、切られた時と区別できるようにするため 200 秒にする。
//  - 受け口は対象の営業を1人ずつ順番に処理し、1人ごとに AI を1回呼ぶ（coachDraft.ts の for 文・2026-12-23 読取）。
//    人数が増えると時間が延びるため、手本の 60 秒では足りず、GitHub 版の 120 秒も 1 回で足りるか分からない。
//    AI 1回の実測時間は未確認（要測定）。
const REQUEST_TIMEOUT_MS = 200_000;

const COUNT_KEYS = [
  "ok", "members", "drafts", "created", "alreadyOrFull", "autoIssued", "autoOff",
  "quota", "failed", "notified", "notifyMissing", "memoryUpdated", "memoryFailed",
];
// skipped は固定語（holiday・disabled・ai_off・not_configured）だけ通す。それ以外の文字列は出さない。
const SKIP_WORD = /^[A-Za-z][A-Za-z0-9_/-]{0,39}$/;

/**
 * 応答本文から件数と状態だけを取り出す。JSON でなければ空。本文そのものは返さない。
 * @param {string} bodyText
 * @returns {Record<string, number | boolean | string>}
 */
function summarizeBody(bodyText) {
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object") return {};
  const out = {};
  for (const key of COUNT_KEYS) {
    const v = parsed[key];
    if (Array.isArray(v)) out[key] = v.length;
    else if (typeof v === "number" || typeof v === "boolean") out[key] = v;
  }
  if (typeof parsed.skipped === "string" && SKIP_WORD.test(parsed.skipped)) out.skipped = parsed.skipped;
  return out;
}

/**
 * 1回分の起動。attempt は 1（1:13 JST・記録のみ）か 2（4:43 JST・失敗した時だけ Teams へ1回）。
 * 依存（fetch・Teams 投稿・ログ）は引数で受け取り、試験で差し替える。
 * @returns {Promise<{ status: number | null, outcome: "ok" | "http_error" | "timeout" | "network" | "no_secret" }>}
 */
async function runSalesCoachDraft({
  attempt,
  env,
  fetchImpl,
  postCard,
  log,
  error,
  timeoutMs = REQUEST_TIMEOUT_MS,
  url = COACH_DRAFT_URL,
}) {
  const label = attempt === 2 ? "4:43 (backup)" : "1:13";
  const cronSecret = env.CRON_SECRET;
  const webhookUrl = env.MONITORING_TEAMS_WEBHOOK_URL;

  if (!cronSecret) {
    log(`[${label}] CRON_SECRET is not set. Skipping coach draft call (no request sent, no notification).`);
    return { status: null, outcome: "no_secret" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let status = 0;
  let summary = {};
  let outcome = "ok";
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${cronSecret}` },
      signal: controller.signal,
    });
    status = res.status;
    // 本文は件数の取り出しにだけ使い、ログには出さない。
    summary = summarizeBody(await res.text());
  } catch (err) {
    outcome = err && err.name === "AbortError" ? "timeout" : "network";
  } finally {
    clearTimeout(timer);
  }

  if (outcome === "timeout" || outcome === "network") {
    status = 0;
    log(`[${label}] request ended without a response: ${outcome} (limit ${Math.round(timeoutMs / 1000)}s)`);
  }
  log(`[${label}] HTTP status: ${status}`);
  log(`[${label}] counts: ${JSON.stringify(summary)}`);

  if (status === 200 && outcome === "ok") {
    log(`[${label}] Sales coach draft run completed.`);
    return { status, outcome: "ok" };
  }

  const finalOutcome = outcome === "ok" ? "http_error" : outcome;
  error(`[${label}] Sales coach draft endpoint did not return 200: ${status || finalOutcome}`);
  if (attempt === 2 && webhookUrl) {
    const shown = status ? `HTTP ${status}` : finalOutcome === "timeout" ? "時間切れ" : "通信失敗";
    const teamsStatus = await postCard(webhookUrl, {
      title: "🔴 devlop cron 失敗検知",
      body: `ワークフロー: \`salesCoachDraftBackup (Azure Functions・4:43)\`\n\n結論: failure (${shown})`,
    });
    log(`[${label}] Teams webhook post: HTTP ${teamsStatus}`);
  } else if (attempt === 2) {
    log(`[${label}] MONITORING_TEAMS_WEBHOOK_URL is not set. Skipping notification.`);
  } else {
    log(`[${label}] Record only (no notification at 1:13; the 4:43 run is the notice point).`);
  }
  return { status, outcome: finalOutcome };
}

module.exports = { runSalesCoachDraft, summarizeBody, COACH_DRAFT_URL, REQUEST_TIMEOUT_MS };
