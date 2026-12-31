const { app } = require("@azure/functions");
const { postFailureCard } = require("../lib/notifyTeams");
const { runSalesAlertsOrThrow } = require("../lib/salesAlertsCore");

// 営業の朝の知らせ（段0・段5・30日無活動）を、時刻どおりに Azure Functions から起動する。
//   - GitHub の schedule は数時間遅れる（12/18 以降の中央値は約 4 時間）ため、時刻どおりに動くこちらへ載せる。
//   - salesAlerts: 平日（月〜金）JST 8:00 の 1 本だけ。予備の起動と GitHub の定期実行は置かない
//     （受け口の ToDo の上限は「1 回の実行」ごとで、何本も動くとその日の ToDo が上限の分ずつ増えるため）。
//   - 失敗した時は Teams へ 1 回だけ知らせ、固定の文の例外で終わる（実行の履歴で「失敗」と見えるように）。
//     失敗した日の流し直しは、GitHub の手動起動（sales-alerts.yml の workflow_dispatch）で行う。
// NCRONTAB は UTC 基準（Linux の Functions）。JST→UTC は −9 時間で、8:00 JST は前日 23:00 UTC。
//   曜日は UTC の日〜木（0-4）が JST の月〜金。時刻の正典はこのファイル。
// 休みの扱いは受け口が持つ: 受け口が止まるのは「会社の休み」の日だけ（何も作らず 200 を返す）。
//   平日の祝日でも、会社の休みでなければ動く。ここでは判定しない。
// Azure の自動のやり直し（retry）は付けない（host.json・関数の定義に無い）。
// 出すのは HTTP の状態と件数だけ（src/lib/salesAlertsCore.js）。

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
