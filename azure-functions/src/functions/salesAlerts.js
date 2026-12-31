const { app } = require("@azure/functions");
const { postFailureCard } = require("../lib/notifyTeams");
const { runSalesAlertsOrThrow } = require("../lib/salesAlertsCore");

// 営業の朝の知らせ（段0・段5・30日無活動）を、時刻どおりに Azure Functions から起動する。
//   - GitHub の schedule は数時間遅れる（12/18 以降の中央値は約 4 時間）ため、時刻どおりに動くこちらへ載せる。
//   - salesAlerts: 平日（月〜金）JST 8:00。記録のみ（失敗しても Teams へは送らない）。
//   - salesAlertsBackup: 平日 JST 8:30。予備。8:00 の失敗や、本番反映・再起動と重なった時の救い。失敗した時だけ Teams へ 1 回送る。
//     8:00 が成功していれば、受け口の台帳（1 日 1 回の一意制約）で何も作らず何も送らない。
// NCRONTAB は UTC 基準（Linux の Functions）。JST→UTC は −9 時間で、8:00 JST は前日 23:00 UTC。
//   曜日は UTC の日〜木（0-4）が JST の月〜金。時刻の正典はこのファイル（GitHub 版の schedule は外す）。
// 会社の休み・祝日の判定は受け口が持つ（休みの日は何も作らず 200 を返す）。ここでは判定しない。
// 失敗した回は、通知を済ませた後で固定の文の例外で終わる（実行の履歴で「失敗」と見えるように）。Azure の自動のやり直し（retry）は付けない（host.json・関数の定義に無い）。
// 出すのは HTTP の状態と件数だけ（src/lib/salesAlertsCore.js）。

function makeHandler(attempt) {
  return async function salesAlertsHandler(myTimer, context) {
    return runSalesAlertsOrThrow({
      attempt,
      env: process.env,
      fetchImpl: fetch,
      postCard: postFailureCard,
      log: (m) => context.log(m),
      error: (m) => (context.error ? context.error(m) : context.log(m)),
    });
  };
}

app.timer("salesAlerts", {
  schedule: "0 0 23 * * 0-4",
  runOnStartup: false,
  handler: makeHandler(1),
});

app.timer("salesAlertsBackup", {
  schedule: "0 30 23 * * 0-4",
  runOnStartup: false,
  handler: makeHandler(2),
});

module.exports = { makeHandler };
