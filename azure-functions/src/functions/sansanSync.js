const { app } = require("@azure/functions");
const { postFailureCard } = require("../lib/notifyTeams");
const { runSansanSync } = require("../lib/sansanSyncCore");

// Sansan の名刺取り込みを、時刻どおりに Azure Functions から起動する（GitHub 版 .github/workflows/sansan-sync.yml は予備として並走）。
//   - GitHub の schedule は最大 5 時間ほど遅れる。受け口の窓は約 30 時間で、遅れが重なると名刺が抜けるため。
//   - 時刻は GitHub 版（UTC 21:20 = JST 6:20）に合わせる。NCRONTAB は UTC 基準（Linux の Functions）。
//     時刻の正典は sansan-sync.yml とこのファイル。他の文書には写さない。
// 受け口は更新日時で upsert するため、GitHub 版と並走しても件数は増えない。
// 出すのは HTTP の状態と件数だけ（src/lib/sansanSyncCore.js）。

async function sansanSyncHandler(myTimer, context) {
  return runSansanSync({
    env: process.env,
    fetchImpl: fetch,
    postCard: postFailureCard,
    log: (m) => context.log(m),
    error: (m) => (context.error ? context.error(m) : context.log(m)),
  });
}

app.timer("sansanSync", {
  schedule: "0 20 21 * * *",
  runOnStartup: false,
  handler: sansanSyncHandler,
});

module.exports = { sansanSyncHandler };
