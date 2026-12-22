const { app } = require("@azure/functions");
const { postFailureCard } = require("../lib/notifyTeams");
const { runSalesCoachDraft } = require("../lib/salesCoachDraftCore");

// 営業コーチの「AIの指示の下書き」を、時刻どおりに Azure Functions から起動する（GitHub 版の予備を兼ねる）。
//   - salesCoachDraft: 毎日 JST 1:13（UTC 16:13）。記録のみ（失敗しても Teams へは送らない）。
//   - salesCoachDraftBackup: 毎日 JST 4:43（UTC 19:43）。予備。夜の本番反映（0〜4時台）の再起動と 1:13 が重なった時の救い。
//     失敗した時だけ Teams へ1回送る。1:13 が成功していれば、受け口側で「作成済み」になり何も増えない（下の確かめ）。
// NCRONTAB は UTC 基準（Linux の Functions）。JST→UTC は −9 時間。詳細は azure-functions/README.md。
// 二重作成・二重課金の抑え方はポータル側（coachDraft.ts の「今日の下書きがもうある」判定）が持つ。
// 本文・件数・人の名前はログに出さない（src/lib/salesCoachDraftCore.js）。

function makeHandler(attempt) {
  return async function salesCoachDraftHandler(myTimer, context) {
    return runSalesCoachDraft({
      attempt,
      env: process.env,
      fetchImpl: fetch,
      postCard: postFailureCard,
      log: (m) => context.log(m),
      error: (m) => (context.error ? context.error(m) : context.log(m)),
    });
  };
}

app.timer("salesCoachDraft", {
  schedule: "0 13 16 * * *",
  runOnStartup: false,
  handler: makeHandler(1),
});

app.timer("salesCoachDraftBackup", {
  schedule: "0 43 19 * * *",
  runOnStartup: false,
  handler: makeHandler(2),
});

module.exports = { makeHandler };
