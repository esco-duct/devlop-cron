/**
 * 営業の朝の知らせ（段0・段5・30日無活動）の起動の中身（Azure Functions 非依存・試験用に分けた）。
 * 呼び先: https://portal.esco-duct.com/api/sales/cron/alerts?kind=... （POST・CRON_SECRET の Bearer）。
 * 起動の登録は src/functions-off/salesAlerts.js。判定はポータル側の受け口が持ち、ここは呼ぶだけ。
 * ログ・知らせには、HTTP の状態と件数などの短い値だけを出し、応答の本文は出さない。
 */

const ALERTS_BASE_URL = "https://portal.esco-duct.com/api/sales/cron/alerts";

// GitHub 版（.github/workflows/sales-alerts.yml）と同じ順。1 つが失敗しても次を呼ぶ（GitHub 版の `if: !cancelled()` と同じ）。
const KINDS = ["stage0", "stage5", "inactivity30"];

// 1 回の呼び出しの待ち時間の上限（ミリ秒）。
const REQUEST_TIMEOUT_MS = 90_000;

const COUNT_KEYS = ["ok", "dryRun", "planned", "created", "failed", "approverCount", "recipients", "sent", "noChannel", "skippedDup"];
// skipped・outcome は、短い語（英数字と _ / -）だけ通す。それ以外の文字列は出さない。
const WORD_KEYS = ["skipped", "outcome"];
const SAFE_WORD = /^[A-Za-z][A-Za-z0-9_/-]{0,39}$/;

/**
 * 応答本文から件数と状態だけを取り出す。JSON でなければ空。本文そのものは返さない。
 * planned・created は種類別の入れ物なので、数の合計に直す。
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
    else if (v && typeof v === "object") {
      out[key] = Object.values(v).reduce((a, n) => a + (typeof n === "number" ? n : 0), 0);
    }
  }
  for (const key of WORD_KEYS) {
    if (typeof parsed[key] === "string" && SAFE_WORD.test(parsed[key])) out[key] = parsed[key];
  }
  return out;
}

/**
 * 1 つの kind を 1 回呼ぶ。
 * @returns {Promise<{ kind: string, status: number, outcome: "ok" | "http_error" | "bad_body" | "timeout" | "network" }>}
 * ok=200 かつ本文の ok が true / http_error=200 以外 / bad_body=200 だが本文の ok が true でない（HTML・空の {}・ok:false など）
 * / timeout=待ち時間の上限 / network=通信失敗
 */
async function callKind({ kind, label, cronSecret, fetchImpl, log, timeoutMs, baseUrl }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let status = 0;
  let summary = {};
  let outcome = "ok";
  try {
    const res = await fetchImpl(`${baseUrl}?kind=${kind}`, {
      method: "POST",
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
    log(`[${label}] ${kind}: request ended without a response: ${outcome} (limit ${Math.round(timeoutMs / 1000)}s)`);
  }
  log(`[${label}] ${kind}: HTTP status: ${status}`);
  log(`[${label}] ${kind}: counts: ${JSON.stringify(summary)}`);
  // 成功にするのは「200 で、かつ本文の ok が true」の時だけ（HTML・空の {}・ok:false は成功にしない）。
  if (outcome === "ok" && status !== 200) outcome = "http_error";
  else if (outcome === "ok" && summary.ok !== true) outcome = "bad_body";
  return { kind, status, outcome };
}

/**
 * 1 回分の起動。失敗（受け口が 200 かつ ok:true を返さない・通信失敗・時間切れ・CRON_SECRET が無い）の時は、Teams へ知らせる事を試みる。
 * 失敗した日の流し直しは、GitHub の手動起動で行う（README）。
 * 依存（fetch・Teams 投稿・ログ）は引数で受け取り、試験で差し替える。
 * @returns {Promise<{ results: Array<{ kind: string, status: number, outcome: "ok" | "http_error" | "bad_body" | "timeout" | "network" }>, outcome: "ok" | "failed" | "no_secret" }>}
 */
async function runSalesAlerts({
  env,
  fetchImpl,
  postCard,
  log,
  error,
  timeoutMs = REQUEST_TIMEOUT_MS,
  baseUrl = ALERTS_BASE_URL,
}) {
  const label = "8:00";
  const cronSecret = env.CRON_SECRET;
  const webhookUrl = env.MONITORING_TEAMS_WEBHOOK_URL;

  async function notifyOnce(body) {
    if (!webhookUrl) {
      log(`[${label}] MONITORING_TEAMS_WEBHOOK_URL is not set. Skipping notification.`);
      return;
    }
    const teamsStatus = await postCard(webhookUrl, {
      title: "🔴 devlop cron 失敗検知",
      body: `ワークフロー: \`salesAlerts (Azure Functions・8:00)\`\n\n結論: failure (${body})`,
    });
    log(`[${label}] Teams webhook post: HTTP ${teamsStatus}`);
  }

  if (!cronSecret) {
    error(`[${label}] CRON_SECRET is not set. No request was sent.`);
    await notifyOnce("設定なし（CRON_SECRET）・呼び出しなし");
    return { results: [], outcome: "no_secret" };
  }

  const results = [];
  for (const kind of KINDS) {
    results.push(await callKind({ kind, label, cronSecret, fetchImpl, log, timeoutMs, baseUrl }));
  }

  const failed = results.filter((r) => r.outcome !== "ok");
  if (failed.length === 0) {
    log(`[${label}] Sales alerts run completed.`);
    return { results, outcome: "ok" };
  }

  for (const f of failed) {
    error(`[${label}] Sales alerts endpoint (${f.kind}) did not return 200 with ok:true: ${f.status || f.outcome}`);
  }
  const shown = failed
    .map((f) => `${f.kind}: ${f.outcome === "bad_body" ? "応答が想定外" : f.status ? `HTTP ${f.status}` : f.outcome === "timeout" ? "時間切れ" : "通信失敗"}`)
    .join(" / ");
  await notifyOnce(shown);
  return { results, outcome: "failed" };
}

// 失敗しても Azure の実行の履歴で「成功」に見えないよう、知らせを試みた後で、
// 呼び出しの失敗か CRON_SECRET が無い時は固定の文だけの例外で終わらせる（例外の文に受け口の返事・秘密の値を入れない）。3 種類を流すのは CRON_SECRET が在る時だけ。
// 例外にするのは知らせを試みた後（知らせの前に例外にしない）。
const FAILURE_MESSAGE = "sales alerts run failed";
async function runSalesAlertsOrThrow(args) {
  const result = await runSalesAlerts(args);
  if (result.outcome !== "ok") throw new Error(FAILURE_MESSAGE);
  return result;
}

module.exports = { runSalesAlerts, runSalesAlertsOrThrow, FAILURE_MESSAGE, summarizeBody, ALERTS_BASE_URL, KINDS, REQUEST_TIMEOUT_MS };
