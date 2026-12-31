# devlop 死活監視 / Graph購読更新 / 緊急報告リマインド（Azure Functions版）

`devlop` 本番（`https://portal.esco-duct.com`・Azure App Service Japan East
`esco-devlop-portal-east`）の死活監視と Microsoft Graph change notification
購読の更新を行う Azure Functions アプリ。2026-09-14 社長決定により、GitHub Actions
（`../.github/workflows/uptime-check.yml` / `renew-subscriptions.yml`）と**並走**で
Azure Functions に作り直したもの。

GitHub Actions 側の schedule 遅延（アカウント側の事象で自力調整不可）を避けるのが目的。
**旧ワークフローは削除しない**（Azure 側の安定を見届けてから別途削除する）。

## 構成

- ホスティング: Azure Functions **Flex Consumption**（Node.js 22 / Linux）
- リージョン: **japanwest**（本番 Japan East と意図的に別リージョン。共倒れ回避）
- リソースグループ: `rg-devlop-cron`
- 関数:
  - `uptimeCheck`（NCRONTAB `0 */5 * * * *`）: `https://portal.esco-duct.com/api/auth/providers`
    を最大3回リトライ、HTTP 200 かつ本文に `azure-ad` を含めば成功。失敗時のみ Teams へ通知。
  - `renewSubscriptions`（NCRONTAB `0 */15 * * * *`）: 同エンドポイント
    `/api/admin/subscriptions/renew` を `Authorization: Bearer <CRON_SECRET>` で呼ぶ。
    200 以外で Teams 通知。
  - `urgentEscalationRemind`（NCRONTAB `0 */5 * * * *`）: 緊急報告の未確認リマインド
    `/api/urgent-escalation/cron/remind` を `Authorization: Bearer <CRON_SECRET>` で呼ぶ。
    GitHub Actions 版（`../.github/workflows/urgent-escalation-remind.yml`・毎時7分）が実測で
    5〜8時間おきにしか起動せず、「緊急=60分後」「重要=翌朝8:30」を守れなかったため追加
    （2026-10-08）。送信判定と1回きりの保証はポータル側が持つので、GitHub 版と並走しても二重送信しない。
    200 以外で Teams 通知（ただし 502＝Teams DM 全件失敗・次回自動再試行 は、ポータル側の
    cron 監視が通知するため重複通知しない）。

## 営業コーチ「AIの指示の下書き」（salesCoachDraft・2026-12-23 追加）

> 正典: 起動の中身は `src/lib/salesCoachDraftCore.js`、登録は `src/functions/salesCoachDraft.js`、試験は `test/salesCoachDraft.test.js`。判定（対象・時刻・1日1回・AI の上限）はポータル側 `modules/sales/server/coachDraft.ts` が正典。

- 関数:
  - `salesCoachDraft`: 毎日 1 回（1 本目）。失敗しても記録のみ（Teams へは送らない）。
  - `salesCoachDraftBackup`: 毎日 1 回（予備・2 本目）。1 本目の失敗や、本番反映・再起動と重なった時の救い。**失敗した時だけ** Teams へ 1 回送る。
  - **時刻の正典は GitHub 版の定義のファイル（`.github/workflows/sales-coach-draft.yml`）と、関数の定義（`src/functions/salesCoachDraft.js`）。ここには写さない**（1 本目は GitHub 版と同じ JST に合わせる）。
- 呼び先: `https://portal.esco-duct.com/api/sales/coach-draft` を `GET`・`Authorization: Bearer <CRON_SECRET>`。
- 時刻は UTC 基準で書いている（Linux の Functions）。JST→UTC は −9 時間。時刻を変える時は UTC で書き直す。Flex Consumption では `WEBSITE_TIME_ZONE` と `TZ` は使えない（Microsoft Learn「Flex Consumption plan hosting」の Considerations・2026-12-24 確認）ため、UTC 直書きが正しい。
- 記録に出すのは HTTP の状態と件数（GitHub 版の jq と同じ項目）だけ。応答の本文・人の名前・例外の本文は出さない（試験で確かめている）。
- **GitHub 版との関係**: `.github/workflows/sales-coach-draft.yml`（devlop-cron）は**予備として残す**（削除しない）。3 つの起動は並走する。下書きの二重作成は受け口が人ごとの鍵の中で「今日の枠が残っているか」を数え直して防ぐ（coachDraft.ts の `decideDraftSlots`）ため、下書きは 1 回分だけ。**ただし `generateCoachDrafts` は鍵の前に回数の計上と AI 呼び出しを行うため、GitHub 版と 1 本目が同時刻に走ると AI が 2 回呼ばれうる**（回数枠は戻されるが、AI の実費とトークン記録は 2 回分）。詳細はポータル側の実装が正典。
- **待ち時間の上限 200 秒**（`REQUEST_TIMEOUT_MS`）の根拠: (1) App Service の front-end は 230 秒（Linux 240 秒）で応答が無いと切る。その前に自分で諦め、切られた時と区別するため。(2) 受け口は対象の営業を 1 人ずつ順番に処理し、1 人ごとに AI を 1 回呼ぶ。手本の 60 秒では足りず、GitHub 版の 120 秒も人数次第で足りないため。AI 1 回の実測時間は**未確認**（要測定・足りなければ数字を変える）。
- **Teams の知らせ**: 2 本目（ログ表題 4:43）の失敗だけ `MONITORING_TEAMS_WEBHOOK_URL`（⚙インフラ運用）へ 1 回。ただしポータル側の cron 監視も HTTP 400 以上の失敗ごとに監視チャネルへ投稿するため（`lib/monitoring/cron.ts` の `alertFailure`）、同じ失敗で 2 つの通知が出る可能性がある。1 本目の失敗でもポータル側の監視は鳴る。

### 止め方（上から順に）
1. **AI の下書きを止める（費用も止まる・最も安全）**: 管理画面 `/sales/admin/coach` の「AIの下書き」を切。受け口は何もせず 200 で返す（AI は呼ばない）。
2. **Azure 側の起動だけ止める**: Azure Portal → Function App `esco-devlop-cron-jw` → 関数 `salesCoachDraft` / `salesCoachDraftBackup` を「無効」にする（コード変更なし・デプロイなし）。GitHub 版は残るので、下書きは毎朝出続ける。
3. GitHub 版も止める: `.github/workflows/sales-coach-draft.yml` の schedule を外す（別作業・社長確認後）。

### 戻し方
- 無効にした関数を「有効」へ戻す（上の 2）。
- コードを戻す: 本 PR のマージ前の版を zip して再デプロイ（デプロイは社長確認後）。
- 1 回分の下書きを取り消す必要がある時は、ポータル側の下書き画面で出す前のものを取り消す（Azure 側では消さない）。

### 確かめ方
- Application Insights（`esco-devlop-cron-jw-ai`）で `[1:13] HTTP status: 200`（ログの表題。実際の起動時刻は上の正典）と `counts:` の行を見る。
- 2 本目のログで `[4:43 (backup)] counts:` の `created` が 0 なら、1 本目の作成分を受け口が「作成済み」と判定した証拠（`alreadyOrFull` が増える）。
- 2 本目で `created` が 1 以上になるのは、1 本目が失敗した人の再試行が成功した時だけ（想定どおり）。

### 費用（2026-12-24 確認）
- 無料枠: **Flex Consumption の On Demand は 月 250,000 実行・100,000 GB-s（サブスクリプション単位・全関数アプリ合算）**。出典: https://azure.microsoft.com/en-us/pricing/details/functions/ （2026-12-24 確認）と Microsoft Learn「Azure Functions Flex Consumption plan hosting」「Estimating consumption-based costs」。
- 単価: 料金ページの金額欄は「$-」（プレースホルダ）で**取れなかった**。Learn の例が置く仮の単価（$0.000026 /GB-s・$0.40 /百万実行）で概算する。実単価は料金計算ツールで要確認。
- 構成（読取で確認）: インスタンスメモリ **2,048 MB（2 GB）**・最大 100 インスタンス・常時待機（always ready）なし＝On Demand。
- 足す量: 1 日 2 回 = 月 60〜62 実行。1 回の上限は待ち 200 秒 → 最大 12,000〜12,400 秒 × 2 GB = **最大 24,000〜24,800 GB-s/月**（通常は 1 回 数十秒で 数千 GB-s）。
- **最悪 月 約 103 円**（31 日の月・全回が時間切れ・無料枠を使い切り済みの場合。24,800 GB-s × $0.000026 ≒ $0.645。30 日月は約 100 円）。**通常 0〜約 30 円**（1 回 60 秒なら約 7,200〜7,400 GB-s）。**単価は Learn の例**（料金ページの金額欄は取れず）。実行回数分は $0.00002 未満で無視できる。社長承認済み（2026-12-24）。
- 既存の 5 分おき 2 関数と 15 分おき 1 関数（月 約 20,160 実行）の GB-s は**未計測**。無料枠の残りは Azure の使用量画面（メトリクス `OnDemandFunctionExecutionUnits ÷ 1,024,000` = GB-s）で確かめる。
- AI の利用料: 下書きの数と回数枠は従来どおり。ただし GitHub 版と同時に走った日は AI の実費が 2 回分かかりうる（上の「GitHub 版との関係」）。時刻を変えるかは別途決める。

## Sansan 名刺の取り込み（sansanSync・2026-12-30 追加）

> 正典: 起動の中身は `src/lib/sansanSyncCore.js`、登録（時刻）は `src/functions/sansanSync.js`、試験は `test/sansanSync.test.js`。時刻の正典は GitHub 版の `.github/workflows/sansan-sync.yml` と `src/functions/sansanSync.js` の 2 つで、ここには写さない（試験で 2 つの一致を確かめている）。取り込みの判定（窓・upsert・続き）はポータル側 `app/api/crm/sansan-sync/route.ts` が正典。

- 目的: GitHub の schedule は最大 5 時間ほど遅れる（12/18〜12/24 実測）。受け口の窓は約 30 時間で、起動の間隔の最大は実測で約 27.3 時間（12/17 6:23 → 12/18 9:41）、余裕は約 2.7 時間しかない。時刻どおりに起動する Azure 版を足す。
- 呼び先: `https://portal.esco-duct.com/api/crm/sansan-sync` を `GET`・`Authorization: Bearer <CRON_SECRET>`。窓（`since`/`until`）は起動時に 1 回だけ決め、続きの呼び出しにも同じ値を渡す。
- 続き: 応答が `done:false` なら `nextPageToken`（と `nextPageOffset`）を付けて続けて呼ぶ。**最大 5 回**で打ち切り、打ち切ったら失敗。
  - **ただし全体 200 秒と両立しない場合がある**: 1 回 60 秒前後かかる日は、実質 3 回前後（4 回目は残り約 20 秒で切れて失敗）。5 回は上限の数字で、200 秒が先に効く。途中で終わった日は失敗として知らせ、後ろのページは次回の窓（約 30 時間）から外れる名刺が出うる。数字を揃えるかは別途決める（今回は据え置き）。
- **待ち時間の上限**: 1 回の呼び出しは 120 秒（受け口の maxDuration は 60 秒・App Service の front-end は 230 秒）。**1 回の実行の全体は 200 秒**（続き 5 回 × 120 秒 = 600 秒まで伸びるのを防ぐ）。超えたら失敗として Teams へ知らせる（試験あり）。**Teams への投稿（上限 30 秒・`notifyTeams.js`）は 200 秒の外**なので、最悪は約 230 秒になる。
- **失敗の扱い**: **`ok` が `true` の時だけ成功**。HTTP 200 以外・時間切れ・通信失敗・`ok` が `true` でない（`false`・欄が無い・本文が読めない 200 を含む）・続きの記号なし・5 回で終わらない、は失敗。失敗した時だけ `MONITORING_TEAMS_WEBHOOK_URL` へ 1 回送る。`CRON_SECRET` が無い時は要求を送らず、`error` で記録し、失敗として Teams へ 1 回知らせる（値は出さない）。なお受け口は `SANSAN_API_KEY` 未設定だと 200 で `ok:false` を返すため、その場合も失敗として知らせる。
- 記録に出すのは HTTP の状態と件数（`ok`・`configured`・`done`・`pages`・`total`・`created`・`updated`）だけ。応答の本文・名刺の内容・例外の本文・トークンの値は出さない（試験で確かめている）。
- **GitHub 版との関係**: `.github/workflows/sansan-sync.yml` は**予備として残す**（削除しない）。並走しても、受け口は更新日時で upsert するので件数は増えない（同じ名刺を 2 回書き直すだけ）。
- 止め方: Azure Portal → Function App `esco-devlop-cron-jw` → 関数 `sansanSync` を「無効」にする（コード変更・デプロイなし）。GitHub 版は残るので取り込み自体は続く。GitHub 版も止める時は `sansan-sync.yml` の schedule を外す（別作業・社長確認後）。
- 戻し方: 関数を「有効」へ戻す。コードを戻す時は本変更のマージ前の版を zip して再デプロイ（デプロイは社長確認後）。
- 確かめ方: Application Insights（`esco-devlop-cron-jw-ai`）で `[sansan-sync] call 1: HTTP status: 200` と `counts:` の行、最後の `Sansan sync completed` を見る。

### 費用（2026-12-30 数え直し）
- 単価（公式）: Azure Retail Prices API（`https://prices.azure.com/api/retail/prices`・サービス Functions・リージョン japanwest・USD）を **2026-12-30 に確認**。Flex Consumption の On Demand は **$0.000026 /GB-s**（無料枠を超えた分）・実行回数は **$0.40 /百万回**（$0.000004 /10 回）。無料枠は月 250,000 実行・100,000 GB-s（サブスクリプション全体で合算）。12/24 の営業コーチの行は Learn の例の単価を使っていたが、同じ値であることが公式 API で確かめられた。
- 為替: 営業コーチの節（約 103 円）と同じ **1 ドル 160 円**で換算する（節ごとに違わないようにそろえた）。
- 構成: インスタンスメモリ 2,048 MB（2 GB）・On Demand（常時待機なし）。
- 足す量: 1 日 1 回 = 月 30〜31 実行。1 回の実行の全体の上限は 200 秒。Teams への投稿（最大 30 秒）が上限の外にあるため、**最悪は 1 回 約 230 秒**で見る: 230 秒 × 2 GB × 31 回 = **14,260 GB-s/月**（投稿が無ければ 12,400 GB-s）。
- **最悪 月 約 59 円**（$0.000026 × 14,260 ≒ $0.37 × 160 円・全回が上限まで使い投稿も 30 秒かかり・無料枠を使い切り済みの場合）。実行回数分は $0.00002 未満で無視できる。**通常は 1 回 60 秒前後で月 約 3,700 GB-s（約 15 円相当・無料枠の内に収まる見込み）**。60 秒は仮定で実測ではない。
- 営業コーチの最悪分（約 24,800 GB-s/月）と合わせた最悪は 約 39,100 GB-s/月。無料枠 100,000 GB-s の内に**収まる見込みだが未確認**: 既存の 5 分おき 2 関数と 15 分おき 1 関数（月 約 20,160 実行）の GB-s は未計測で、1 回 2 秒なら それだけで約 80,000 GB-s になりうる。無料枠の残りは Azure の使用量画面（メトリクス `OnDemandFunctionExecutionUnits ÷ 1,024,000` = GB-s）で確かめる。

## 営業の朝の知らせ（salesAlerts・2027-01-01 追加）

> 正典: 起動の中身は `src/lib/salesAlertsCore.js`、登録（時刻）は `src/functions/salesAlerts.js`、試験は `test/salesAlerts.test.js`。判定（会社の休み・対象・1 日 1 回・クールダウン・ToDo の上限）はポータル側 `app/api/sales/cron/alerts/route.ts` と `modules/sales/server/alerts/run.ts` が正典で、ここでは判定を足さない。時刻の正典は `salesAlerts.js`（手順の説明に書く時刻はその写しで、変えた時はこの節も直す。試験が `salesAlerts.js` の値を確かめる）。

### 関数
- 呼び先: `https://portal.esco-duct.com/api/sales/cron/alerts?kind=stage0|stage5|inactivity30` を `POST`・`Authorization: Bearer <CRON_SECRET>`。3 種類を順に 1 回ずつ。1 つが失敗しても残りを呼ぶ。
- `salesAlerts`: 平日（月〜金）に 1 日 1 回、1 本だけ。**予備の起動は置かない**。GitHub 版の定期実行も置かない（理由は下の「GitHub 版との関係」）。
- 成功にするのは「HTTP 200 かつ本文の `ok` が true」だけ。HTML・空の `{}`・`ok:false` は失敗。
- 失敗した時（受け口が成功を返さない・通信失敗・時間切れ・`CRON_SECRET` が無い）は、Teams（`MONITORING_TEAMS_WEBHOOK_URL`）へ 1 回だけ知らせ、その後に固定の文の例外で終わる（実行の履歴で「失敗」と見える）。例外の文に受け口の返事・秘密の値は入れない。Azure の自動のやり直し（retry）は付けていない。
- 休みの扱いは受け口が持つ: 受け口が止まるのは**会社の休み**の日だけ（何も作らず何も送らず 200 を返す）。平日の祝日でも、会社の休みでなければ動く。この関数は判定しない。
- 同じ日に再び流れても、受け口の台帳（`SalesAlertLog` の一意制約）が同じ ToDo・同じダイジェストを作り直さない。
- 時刻は UTC 基準で書いている（Linux の Functions）。JST→UTC は −9 時間で、平日（月〜金）の日本時間 8:00 は UTC の前日 23:00（曜日は UTC の日〜木）。時刻を変える時は UTC で書き直す。Flex Consumption では `WEBSITE_TIME_ZONE` と `TZ` は使えない（「コーチ」の節と同じ）。
- 記録に出すのは HTTP の状態と件数・固定語（`skipped`・`outcome`）だけ。応答の本文・人の名前・例外の本文は出さない（試験で確かめている）。
- **待ち時間の上限 90 秒**（1 回の呼び出しごと・`REQUEST_TIMEOUT_MS`）の根拠: 受け口の最大実行時間は 60 秒（`route.ts` の `maxDuration`）で、App Service の front-end は 230 秒で切る。その前に自分で諦め、切られた時と区別するため。
- **Teams の知らせ**: この関数からは失敗の回に 1 回だけ。ただしポータル側の cron 監視も HTTP 400 以上の失敗ごとに監視チャネルへ投稿するため（`lib/monitoring/cron.ts` の `withCronMonitoring`→`alertFailure`）、同じ失敗で 2 つの通知が出ることがある（「コーチ」の節の「Teams の知らせ」と同じ）。

### GitHub 版との関係
- `.github/workflows/sales-alerts.yml` は **schedule を外し、手動起動（`workflow_dispatch`・既定は `dry_run=true`）だけ**残した。定期実行は Azure の 1 本だけで、**並走の期間は作らない**。
- 理由: 受け口の ToDo の上限（環境変数 `SALES_ALERT_TODO_MAX_PER_RUN`・入れた時だけ効き、未設定は上限なし＝見送り候補の種類だけ従来の 50 件）は「1 日」ではなく**「1 回の実行」ごと**。複数の起動元（予備・GitHub 版）が同じ日に動くと、その日の ToDo が上限の分ずつ増える。
- 重複を防ぐ仕組みはこの関数側に足していない（受け口の台帳に任せる）。

### 切り替えの手順（GitHub の定期実行 → Azure）
順番を守る。②〜④は**次の平日 8:00（日本時間）までに**終える（②で GitHub の予定が止まるため、④までに間に合わないとその日の朝の知らせが出ない）。
1. App Settings に要る名前がそろっているかを見る（`CRON_SECRET`・`MONITORING_TEAMS_WEBHOOK_URL`。**名前だけ見て、値は出さない**）。
2. 平日の 8:00 をまたがない時間に、この PR を取り込む（GitHub の予定が止まる）。
3. 続けて、本流の先頭から zip で配置する（下の「デプロイ」の手順）。
4. 関数 `salesAlerts` が登録され、定義の schedule（`0 0 23 * * 0-4`・UTC＝次の実行が平日 8:00 日本時間）になっている事を見る。
5. 最初の回の結果を、Application Insights の記録で見る（下の「確かめ方」）。
- 間に合わない時の戻し方（1 行）: `sales-alerts.yml` に `schedule`（`cron: "0 23 * * 0-4"`）を戻す（この PR の `sales-alerts.yml` の変更を revert）か、その日だけ GitHub の手動起動（`dry_run=false`）で流す。

### 止め方
1. Azure Portal → Function App `esco-devlop-cron-jw` → 関数 `salesAlerts` を「無効」にする（コード変更・デプロイなし）。この間、定期実行は無くなる（GitHub 版も外してあるため）。ポータル側の cron 監視は、3 日（`expectedMinutes`）実行が無いと未実行として知らせる（`lib/monitoring/cron.ts` の `sales/alerts-*`）。

### 戻し方
- 「無効」を「有効」へ戻す。
- コードを戻す: この PR のマージ前の版を zip して再デプロイ（`salesAlerts` の関数が消える。デプロイは社長確認後）。
- GitHub 版へ戻す時は、`sales-alerts.yml` に `schedule`（`cron: "0 23 * * 0-4"`）を戻す（この PR の `sales-alerts.yml` の変更を revert）。**このとき Azure の `salesAlerts` は先に「無効」にする**（同時に動かさない）。

### 失敗した日の流し直し
- GitHub の Actions → `sales-alerts` → 「Run workflow」で、`dry_run` を **false** にして手動で流す（`true` は件数の確認だけで、書込み・送信はしない）。
- **流し直しではその日の ToDo が、1 回の実行の上限（`SALES_ALERT_TODO_MAX_PER_RUN`・入れてある時。未設定なら種類ごとの従来の件数）の分だけ追加で作られうる**（上限は 1 回の実行ごとのため）。同じ物件の ToDo・同じダイジェストは台帳が止めるが、前回の実行で上限のために見送った分（`heldBack`）は今回作られる。
- 流し直す前に、まず `dry_run=true` で件数を確かめる。

### 確かめ方
- Application Insights（`esco-devlop-cron-jw-ai`）で `[8:00] stage0: HTTP status: 200` と `counts:`、最後の `Sales alerts run completed` を見る。会社の休みの日は `skipped` が `company-closure` の件数行になる（受け口の今の動き）。
- 失敗した日は、同じ実行の履歴が「失敗」で、この関数からは Teams へ 1 回出る（ポータル側の監視の知らせと重なることがある・上の「Teams の知らせ」）。

### 費用（概算・未計測）
- 構成は他の関数と同じ（Flex Consumption・On Demand・インスタンスメモリ 2 GB）。足す量は 平日 約 22 回/月 × 3 呼び出し（1 回の上限は待ち 90 秒）= 最大 約 12,000 GB-s/月。通常は 1 呼び出し数秒で、その数十分の一。
- 無料枠（月 100,000 GB-s・250,000 実行・サブスクリプション全体）の中に収まる見込みだが、既存の関数の使用量は**未計測**なので断定しない。使用量は上の「コーチ」の節の費用に書いた測り方（メトリクス `OnDemandFunctionExecutionUnits`）で確かめる。単価は料金計算ツールで要確認。

## App Settings（値はコードに書かない）

| 名前 | 用途 | 未設定時の挙動 |
|---|---|---|
| `MONITORING_TEAMS_WEBHOOK_URL` | Teams「⚙インフラ運用」ch への失敗通知 | 通知をスキップしログのみ（Teamsを汚染しない） |
| `CRON_SECRET` | `esco-devlop-portal-east` の同名 App Setting と同じ値 | `renewSubscriptions` はリクエスト自体をスキップ。`salesAlerts` は呼び出しをせず、Teams へ 1 回知らせて失敗で終わる |

## デプロイ

Flex Consumption は zip deploy（One Deploy）のみ:

```bash
cd azure-functions
zip -r ../func-package.zip . -x '*.git*' -x 'local.settings.json' -x 'node_modules/.cache/*'
az functionapp deployment source config-zip \
  --src ../func-package.zip \
  --name esco-devlop-cron-jw \
  --resource-group rg-devlop-cron \
  --build-remote true
```

## ローカル開発

```bash
cp local.settings.json.example local.settings.json
# local.settings.json に値を入れる（このファイルは.gitignore対象）
npm install
npm start
```

## 監視

Application Insights `esco-devlop-cron-jw-ai`（リソースグループ `rg-devlop-cron`）で
実行ログ・失敗を確認する。
