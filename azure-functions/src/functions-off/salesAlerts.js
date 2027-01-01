const { app } = require("@azure/functions");
const { postFailureCard } = require("../lib/notifyTeams");
const { runSalesAlertsOrThrow } = require("../lib/salesAlertsCore");

// 【今は登録されない】起動元と時刻の正典は GitHub の .github/workflows/sales-alerts.yml（平日 日本時間 8:00）。
// 置く時は、このファイルを src/functions へ戻し、同じ日に GitHub の schedule を外す（両方を同時に有効にしない）。
// 以下は置いた時の説明: 営業の朝の知らせ（段0・段5・30日無活動）を、平日（月〜金）の日本時間 8:00 に、Azure Functions から 1 日 1 回起動する。
// 動きの正典: src/lib/salesAlertsCore.js と、ポータルの受け口（app/api/sales/cron/alerts/route.ts）。ここでは判定しない。
// NCRONTAB は UTC 基準: 日本時間 8:00 は前日 23:00 UTC・曜日は UTC の日〜木（0-4）。置いた時の時刻はこのファイルの定義（今の正典は sales-alerts.yml）。
// 呼び出しの失敗か CRON_SECRET が無い時は、知らせを出す事を試みた後で、固定の文の例外で終わる（実行の履歴で「失敗」と見える）。3 種類を流すのは CRON_SECRET が在る時だけ。
// Azure の自動のやり直しは付けない。

async function salesAlertsHandler(myTimer, context) {
  return runSalesAlertsOrThrow({
    env: process.env,
    fetchImpl: fetch,
    postCard: postFailureCard,
    log: (m) => context.log(m),
    error: (m) => (context.error ? context.error(m) : context.log(m)),
  });
}

app.timer("salesAlerts", {
  schedule: "0 0 23 * * 0-4",
  runOnStartup: false,
  handler: salesAlertsHandler,
});

module.exports = { salesAlertsHandler };
