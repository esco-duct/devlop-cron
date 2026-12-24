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

## App Settings（値はコードに書かない）

| 名前 | 用途 | 未設定時の挙動 |
|---|---|---|
| `MONITORING_TEAMS_WEBHOOK_URL` | Teams「⚙インフラ運用」ch への失敗通知 | 通知をスキップしログのみ（Teamsを汚染しない） |
| `CRON_SECRET` | `esco-devlop-portal-east` の同名 App Setting と同じ値 | `renewSubscriptions` はリクエスト自体をスキップ |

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
